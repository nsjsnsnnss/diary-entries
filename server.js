"use strict";

/* ============================================================
 * Shared Diary Entries — server.js
 *
 * Express + PostgreSQL backend for the shared scrapbook.
 * Serves the static frontend from public/ and exposes a small
 * JSON API used by public/app.js.
 *
 * Environment:
 *   DATABASE_URL  PostgreSQL connection string (required).
 *   PORT          Defaults to 3000. Railway provides this.
 * ============================================================ */

const path = require("path");
const express = require("express");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL — set it to your PostgreSQL connection string.");
  process.exit(1);
}

/* ---------- database ---------- */

// Managed Postgres providers (Railway, Heroku, Supabase…) usually
// require TLS and terminate it upstream, so unknown CAs are accepted.
// Railway's internal plugin endpoint is often plain TCP, in which case
// the connection string typically carries sslmode=disable and TLS
// is skipped here.
const sslDisabled = /sslmode=disable/i.test(process.env.DATABASE_URL || "");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslDisabled ? undefined : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
});

pool.on("error", (err) => console.error("Unexpected pg pool error:", err.message));

/** Create the schema on first boot; extends gracefully on later boots. */
async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS journals (
      code        TEXT PRIMARY KEY,          -- 6-char room code
      name        TEXT NOT NULL,
      type        TEXT NOT NULL DEFAULT 'shared',  -- 'shared' | 'private'
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS members (
      journal_code TEXT NOT NULL REFERENCES journals(code) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      joined_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (journal_code, name)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS entries (
      id           TEXT PRIMARY KEY,          -- client-generated id
      journal_code TEXT NOT NULL REFERENCES journals(code) ON DELETE CASCADE,
      author       TEXT NOT NULL,
      text         TEXT NOT NULL DEFAULT '',
      entry_date   TEXT NOT NULL,             -- 'YYYY-MM-DD' kept as entered
      photo        TEXT,                      -- compressed base64 JPEG
      reminder     TEXT,                      -- 'YYYY-MM-DD' or NULL
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS entries_journal_idx ON entries (journal_code);`);
}

/* ---------- helpers ---------- */

const CODE_RE = /^[A-Z0-9]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate a room code from a route param. */
function validCode(code) {
  return typeof code === "string" && CODE_RE.test(code.toUpperCase());
}

/** Send a JSON error body. */
function fail(res, status, message) {
  res.status(status).json({ error: message });
}

/** Entry row -> API entry object (photo included). */
function rowToEntry(row) {
  return {
    id: row.id,
    author: row.author,
    text: row.text || "",
    date: row.entry_date,
    photo: row.photo || null,
    reminder: row.reminder || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/** Journal row (+ already fetched members/entries) -> API journal object. */
function rowToJournal(row, members, entries) {
  return {
    code: row.code,
    name: row.name,
    type: row.type,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    members,
    entries,
  };
}

/* ---------- API routes ---------- */

const api = express.Router();
api.use(express.json({ limit: "12mb" })); // roomy enough for base64 photos

/** Health check. */
api.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

/** Create a journal. Body: { code, name, type, author } */
api.post("/journals", async (req, res) => {
  const code = String(req.body.code || "").toUpperCase();
  const name = String(req.body.name || "").trim().slice(0, 80);
  const type = req.body.type === "private" ? "private" : "shared";
  const author = String(req.body.author || "").trim().slice(0, 40);

  if (!CODE_RE.test(code)) return fail(res, 400, "A 6-character room code is required.");
  if (!name) return fail(res, 400, "Journal name is required.");
  if (!author) return fail(res, 400, "Display name is required.");

  try {
    const created = await pool.query(
      "INSERT INTO journals (code, name, type) VALUES ($1, $2, $3) RETURNING *",
      [code, name, type]
    );
    await pool.query("INSERT INTO members (journal_code, name) VALUES ($1, $2)", [code, author]);
    res.status(201).json(rowToJournal(created.rows[0], [author], []));
  } catch (err) {
    if (err.code === "23505") return fail(res, 409, "That room code is already in use — try again.");
    throw err;
  }
});

/** Join a journal (or re-enter it). Body: { name } */
api.post("/journals/:code/join", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");
  const name = String(req.body.name || "").trim().slice(0, 40);
  if (!name) return fail(res, 400, "Display name is required.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const journal = await client.query("SELECT * FROM journals WHERE code = $1 FOR UPDATE", [code]);
    if (journal.rows.length === 0) {
      await client.query("ROLLBACK");
      return fail(res, 404, "No journal with that code — double-check it with your friend.");
    }
    await client.query(
      "INSERT INTO members (journal_code, name) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [code, name]
    );
    const members = await client.query(
      "SELECT name FROM members WHERE journal_code = $1 ORDER BY joined_at",
      [code]
    );
    const entries = await client.query(
      "SELECT * FROM entries WHERE journal_code = $1 ORDER BY entry_date DESC, created_at DESC",
      [code]
    );
    await client.query("COMMIT");
    res.json(rowToJournal(journal.rows[0], members.rows.map((r) => r.name), entries.rows.map(rowToEntry)));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

/** Fetch a journal with members and entries. */
api.get("/journals/:code", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");

  const journal = await pool.query("SELECT * FROM journals WHERE code = $1", [code]);
  if (journal.rows.length === 0) return fail(res, 404, "No journal with that code.");
  const members = await pool.query(
    "SELECT name FROM members WHERE journal_code = $1 ORDER BY joined_at",
    [code]
  );
  const entries = await pool.query(
    "SELECT * FROM entries WHERE journal_code = $1 ORDER BY entry_date DESC, created_at DESC",
    [code]
  );
  res.json(rowToJournal(journal.rows[0], members.rows.map((r) => r.name), entries.rows.map(rowToEntry)));
});

/**
 * List journals for the "My Journals" switcher.
 * Query: ?codes=ABC123,XYZ789 (room codes this device joined).
 * Returns a light summary: code, name, type, entry count — no photos,
 * so the switcher loads fast even for photo-heavy journals.
 */
api.get("/journals", async (req, res) => {
  const codes = String(req.query.codes || "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => CODE_RE.test(c))
    .slice(0, 50);
  if (!codes.length) return res.json([]);

  const rows = await pool.query(
    `SELECT j.code, j.name, j.type, j.created_at,
            count(e.id)::int AS entry_count
     FROM journals j
     LEFT JOIN entries e ON e.journal_code = j.code
     WHERE j.code = ANY($1::text[])
     GROUP BY j.code
     ORDER BY j.created_at DESC`,
    [codes]
  );
  res.json(
    rows.rows.map((r) => ({
      code: r.code,
      name: r.name,
      type: r.type,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      entryCount: r.entry_count,
    }))
  );
});

/** Add an entry. Body: { author, text, date, photo, reminder } */
api.post("/journals/:code/entries", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");

  const author = String(req.body.author || "").trim().slice(0, 40);
  const text = String(req.body.text || "").trim().slice(0, 2000);
  let date = String(req.body.date || "");
  let reminder = req.body.reminder ? String(req.body.reminder) : null;
  let photo = typeof req.body.photo === "string" ? req.body.photo : null;

  if (!author) return fail(res, 400, "Author name is required.");
  if (!text && !photo) return fail(res, 400, "An entry needs text or a photo.");
  if (!DATE_RE.test(date)) date = new Date().toISOString().slice(0, 10);
  if (reminder && !DATE_RE.test(reminder)) reminder = null;
  if (photo && !/^data:image\/[a-z+]+;base64,/i.test(photo)) {
    return fail(res, 400, "Photo must be a base64 data URL.");
  }
  // Hard ceiling protects the DB row size even if compression failed
  // somewhere upstream; the frontend already compresses to ~100-300 KB.
  if (photo && photo.length > 3_000_000) {
    return fail(res, 413, "Photo is too large — try a smaller one.");
  }

  const exists = await pool.query("SELECT 1 FROM journals WHERE code = $1", [code]);
  if (exists.rows.length === 0) return fail(res, 404, "No journal with that code.");

  const id = req.body.id || null; // client-generated id, kept if present
  const inserted = await pool.query(
    `INSERT INTO entries (id, journal_code, author, text, entry_date, photo, reminder)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE
       SET journal_code = EXCLUDED.journal_code,
           author = EXCLUDED.author,
           text = EXCLUDED.text,
           entry_date = EXCLUDED.entry_date,
           photo = EXCLUDED.photo,
           reminder = EXCLUDED.reminder
     RETURNING *`,
    [id, code, author, text, date, photo, reminder]
  );
  res.status(201).json(rowToEntry(inserted.rows[0]));
});

/** Delete one entry. */
api.delete("/journals/:code/entries/:id", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  const id = String(req.params.id || "");
  if (!CODE_RE.test(code) || !id) return fail(res, 400, "Invalid journal code or entry id.");

  const result = await pool.query(
    "DELETE FROM entries WHERE journal_code = $1 AND id = $2 RETURNING id",
    [code, id]
  );
  if (result.rows.length === 0) return fail(res, 404, "Entry not found.");
  res.json({ deleted: true, id });
});

/** Delete a whole journal (owner action from the switcher). */
api.delete("/journals/:code", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");

  const result = await pool.query("DELETE FROM journals WHERE code = $1 RETURNING code", [code]);
  if (result.rows.length === 0) return fail(res, 404, "No journal with that code.");
  res.json({ deleted: true, code });
});

/* ---------- static frontend & wiring ---------- */

app.use("/api", api);

app.use(express.static(path.join(__dirname, "public")));

// SPA-style fallback: any other GET serves the app shell so a deep
// invite link like /?room=ABC123 always lands on the app.
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api")) return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// JSON error handler (keeps API clients from receiving HTML stacks).
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err.message);
  if (res.headersSent) return next(err);
  const status = err.type === "entity.too.large" ? 413 : 500;
  res.status(status).json({ error: status === 413 ? "Payload too large." : "Something went wrong on our side." });
});

/* ---------- boot ---------- */

initSchema()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Shared Diary Entries listening on http://0.0.0.0:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database schema:", err.message);
    process.exit(1);
  });
