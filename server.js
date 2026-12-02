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
const multer = require("multer");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

/* ---------- media upload limits ---------- */

const MAX_FILES_PER_ENTRY = 5;
const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB per image/video
const MAX_BODY_BYTES = MAX_FILES_PER_ENTRY * MAX_FILE_BYTES + 1 * 1024 * 1024; // files + fields

// multer keeps uploads in memory (never on disk — Railway's disk is
// ephemeral); the buffers go straight into PostgreSQL BYTEA.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_FILES_PER_ENTRY, fileSize: MAX_FILE_BYTES },
});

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
  // Media lives in the database (BYTEA), not on disk — Railway's filesystem
  // is ephemeral. Additive only: existing tables/columns are never touched,
  // so entries created with the old single-photo column keep working.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS entry_media (
      id         SERIAL PRIMARY KEY,
      entry_id   TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      mime_type  TEXT NOT NULL,
      data       BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS entry_media_entry_idx ON entry_media (entry_id);`);
}

/* ---------- helpers ---------- */

const CODE_RE = /^[A-Z0-9]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIME_RE = /^(image|video)\/[a-z0-9.+-]+$/i;

/** Allowed media mime types (kept permissive for phone camera formats). */
function isAllowedMime(mime) {
  return typeof mime === "string" && MIME_RE.test(mime) && !/^video\/x-matroska/i.test(mime);
}

/** Validate a room code from a route param. */
function validCode(code) {
  return typeof code === "string" && CODE_RE.test(code.toUpperCase());
}

/** Send a JSON error body. */
function fail(res, status, message) {
  res.status(status).json({ error: message });
}

/**
 * Entry row (+ already fetched media rows) -> API entry object.
 * `media` is the new shape: [{ id, mimeType, url }]. Entries created
 * before this upgrade stored a single base64 `photo`, which is still
 * returned so old cards keep rendering.
 */
function rowToEntry(row, mediaRows) {
  const media = (mediaRows || []).map((m) => ({
    id: m.id,
    mimeType: m.mime_type,
    url: `/api/media/${m.id}`,
  }));
  return {
    id: row.id,
    author: row.author,
    text: row.text || "",
    date: row.entry_date,
    photo: row.photo || null,
    media,
    reminder: row.reminder || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/** Load media rows for a set of entry ids, grouped by entry_id. */
async function loadMediaForEntries(entryIds) {
  if (!entryIds.length) return new Map();
  const rows = await pool.query(
    "SELECT id, entry_id, mime_type FROM entry_media WHERE entry_id = ANY($1::text[]) ORDER BY id",
    [entryIds]
  );
  const map = new Map();
  for (const r of rows.rows) {
    if (!map.has(r.entry_id)) map.set(r.entry_id, []);
    map.get(r.entry_id).push(r);
  }
  return map;
}

/** Fetch entries for a journal code, with media attached. */
async function loadEntries(code) {
  const entries = await pool.query(
    "SELECT * FROM entries WHERE journal_code = $1 ORDER BY entry_date DESC, created_at DESC",
    [code]
  );
  const mediaMap = await loadMediaForEntries(entries.rows.map((r) => r.id));
  return entries.rows.map((r) => rowToEntry(r, mediaMap.get(r.id)));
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
// JSON for most routes; the entries POST uses its own body parsing
// (multipart via multer, or JSON for the legacy single-photo path).
api.use(express.json({ limit: "12mb" }));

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
    res.json(rowToJournal(journal.rows[0], members.rows.map((r) => r.name), await loadEntries(code)));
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
  res.json(rowToJournal(journal.rows[0], members.rows.map((r) => r.name), await loadEntries(code)));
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

/**
 * Add an entry. Sent as multipart/form-data so it can carry media files:
 *   fields: id, author, text, date, reminder
 *   files:  media (up to 5 images/videos, 15 MB each)
 * The old JSON body (single base64 photo) is still accepted so older
 * clients keep working.
 */
api.post("/journals/:code/entries", (req, res, next) => {
  // Detect multipart by content type; otherwise fall back to JSON parsing.
  const isMultipart = /^multipart\/form-data/i.test(req.headers["content-type"] || "");
  if (!isMultipart) return next("route");
  upload.array("media", MAX_FILES_PER_ENTRY)(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_COUNT") {
        return fail(res, 400, `That's too many files — up to ${MAX_FILES_PER_ENTRY} photos/videos per memory.`);
      }
      if (err.code === "LIMIT_FILE_SIZE") {
        return fail(res, 413, "One of those files is over 15 MB — trim the video or use a smaller photo.");
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE") {
        return fail(res, 400, "Unexpected upload field — files must be sent as 'media'.");
      }
      return fail(res, 500, "Upload failed — please try again.");
    }
    createEntry(req, res, req.body, req.files || []).catch(next);
  });
});

/** Old-style JSON entry creation (base64 single photo), kept for compatibility. */
api.post("/journals/:code/entries", express.json({ limit: "12mb" }), async (req, res) => {
  await createEntry(req, res, req.body, []);
});

/** Shared entry-creation logic for multipart and JSON clients. */
async function createEntry(req, res, body, files) {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");

  const author = String(body.author || "").trim().slice(0, 40);
  const text = String(body.text || "").trim().slice(0, 2000);
  let date = String(body.date || "");
  let reminder = body.reminder ? String(body.reminder) : null;
  let photo = typeof body.photo === "string" ? body.photo : null;

  if (!author) return fail(res, 400, "Author name is required.");
  if (files.length > MAX_FILES_PER_ENTRY) {
    return fail(res, 400, `That's too many files — up to ${MAX_FILES_PER_ENTRY} photos/videos per memory.`);
  }
  for (const f of files) {
    if (!isAllowedMime(f.mimetype)) {
      return fail(res, 400, `“${f.originalname}” isn't a photo or video we can save.`);
    }
    if (f.size > MAX_FILE_BYTES) {
      return fail(res, 413, `“${f.originalname}” is over 15 MB — trim the video or use a smaller photo.`);
    }
  }
  const hasMedia = files.length > 0;
  if (!text && !photo && !hasMedia) return fail(res, 400, "An entry needs text, a photo, or a video.");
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

  const id = body.id || null; // client-generated id, kept if present
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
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
    const entryRow = inserted.rows[0];
    // On a retried (id-conflict) upload, replace the old media set.
    await client.query("DELETE FROM entry_media WHERE entry_id = $1", [entryRow.id]);
    for (const f of files) {
      await client.query(
        "INSERT INTO entry_media (entry_id, mime_type, data) VALUES ($1, $2, $3)",
        [entryRow.id, f.mimetype, f.buffer]
      );
    }
    await client.query("COMMIT");
    const media = await pool.query(
      "SELECT id, mime_type FROM entry_media WHERE entry_id = $1 ORDER BY id",
      [entryRow.id]
    );
    res.status(201).json(rowToEntry(entryRow, media.rows));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Serve one media file with full Range (206 Partial Content) support so
 * videos stream and scrub properly in iPhone Safari and Android Chrome.
 */
api.get("/media/:id(\\d+)", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, 400, "Invalid media id.");

  const result = await pool.query("SELECT mime_type, data FROM entry_media WHERE id = $1", [id]);
  if (result.rows.length === 0) return fail(res, 404, "Media not found.");
  const { mime_type: mimeType, data } = result.rows[0];
  const size = data.length; // BYTEA arrives as Buffer

  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", mimeType);
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    res.setHeader("Content-Length", size);
    return res.status(200).end(data);
  }

  // Parse "bytes=start-end" (end optional; multiple ranges not supported —
  // browsers only ever send single ranges).
  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!match) return fail(res, 416, "Invalid range.");

  let start = match[1] === "" ? 0 : Number(match[1]);
  let end = match[2] === "" ? size - 1 : Number(match[2]);
  if (match[1] === "" && match[2] !== "") {
    // Suffix form "bytes=-N": last N bytes.
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    res.setHeader("Content-Range", `bytes */${size}`);
    return res.status(416).end();
  }
  end = Math.min(end, size - 1);

  const chunk = data.subarray(start, end + 1);
  res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.setHeader("Content-Length", chunk.length);
  res.status(206).end(chunk);
});

/** Delete one entry (media cascades via FK). */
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
  const isTooLarge = err.type === "entity.too.large" || err.code === "LIMIT_FILE_SIZE";
  const status = isTooLarge ? 413 : 500;
  const message = isTooLarge
    ? "That upload is over 15 MB — trim the video or use a smaller photo."
    : err.code === "LIMIT_FILE_COUNT"
      ? "That's too many files — up to 5 photos/videos per memory."
      : "Something went wrong on our side.";
  res.status(status).json({ error: message });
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
