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

  // ---- customization & social layer (all additive) ----
  // Journal profile customization: avatar/cover images (asset ids), background
  // color/gradient, diary font, accent color and decorative stickers.
  await pool.query(`ALTER TABLE journals ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}';`);
  // Per-entry customization: font, text color, card tint, stickers and the
  // photo filter chosen per uploaded image (by upload order).
  await pool.query(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}';`);
  // Per-entry music: { type: 'upload'|'url', mediaId|url, title, artist }.
  await pool.query(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS music JSONB;`);
  // Standalone images (journal avatars/covers) — no FK, deliberately.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS assets (
      id         SERIAL PRIMARY KEY,
      mime_type  TEXT NOT NULL,
      data       BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // One like per (entry, visitor). `visitor` is a client-generated UUID
  // (the app has no accounts).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS entry_likes (
      id         SERIAL PRIMARY KEY,
      entry_id   TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      visitor    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (entry_id, visitor)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS entry_comments (
      id         SERIAL PRIMARY KEY,
      entry_id   TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
      author     TEXT NOT NULL,
      text       TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS entry_comments_entry_idx ON entry_comments (entry_id);`);
}

/* ---------- helpers ---------- */

const CODE_RE = /^[A-Z0-9]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIME_RE = /^(image|video|audio)\/[a-z0-9.+-]+$/i;
// Largest accepted customization JSON payload (settings / music).
const MAX_JSON_BYTES = 20 * 1024;

/** Allowed media mime types (kept permissive for phone camera formats). */
function isAllowedMime(mime) {
  return typeof mime === "string" && MIME_RE.test(mime) && !/^video\/x-matroska/i.test(mime);
}

/**
 * Parse a JSON string field (multipart form) or object (JSON body) into a
 * plain object, with a size guard. Returns null when absent/invalid.
 */
function parseJsonField(value) {
  if (value == null) return null;
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  if (value.length > MAX_JSON_BYTES) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Sanitize a like-count query param into a safe integer. */
function toCount(n) {
  const x = Number(n);
  return Number.isInteger(x) && x > 0 ? x : 0;
}

function isAudioMime(mime) {
  return typeof mime === "string" && /^audio\//i.test(mime);
}

/**
 * Map browser-detected audio mime types to the exact Content-Types the
 * <audio> element expects for metadata parsing. Unknown audio types pass
 * through unchanged; empty/mislabeled ones get a best guess from the
 * filename so playback still works.
 */
const AUDIO_MIME_FIXES = {
  "audio/mpeg3": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-mpeg-3": "audio/mpeg",
  "audio/mpeg3": "audio/mpeg",
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/aac": "audio/mp4",
  "audio/x-aac": "audio/mp4",
  "audio/mp4a": "audio/mp4",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/vorbis": "audio/ogg",
  "audio/ogg-codecs": "audio/ogg",
  "application/ogg": "audio/ogg",
  "audio/webm": "audio/ogg", // browsers handle webm audio via ogg path; kept permissive
  "audio/opus": "audio/ogg",
  "audio/flac": "audio/flac",
  "video/ogg": "audio/ogg",
};

const AUDIO_EXT_MIME = [
  [/\.mp3$/i, "audio/mpeg"],
  [/\.m4a$/i, "audio/mp4"],
  [/\.aac$/i, "audio/mp4"],
  [/\.(wav|wave)$/i, "audio/wav"],
  [/\.ogg$/i, "audio/ogg"],
  [/\.oga$/i, "audio/ogg"],
  [/\.opus$/i, "audio/ogg"],
  [/\.flac$/i, "audio/flac"],
  [/\.webm$/i, "audio/webm"],
];

function normalizeAudioMime(mime, filename) {
  let m = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  if (m && !AUDIO_MIME_FIXES[m] && /^audio\//.test(m)) return m; // already a clean audio/* type
  if (AUDIO_MIME_FIXES[m]) return AUDIO_MIME_FIXES[m];
  for (const [re, fixed] of AUDIO_EXT_MIME) {
    if (re.test(filename || "")) return fixed;
  }
  return m || "audio/mpeg";
}

/**
 * Validate/normalize the per-entry music object:
 *   { type: 'upload' | 'url', url?, title, artist }
 * 'upload' entries get their mediaId attached server-side after the audio
 * file lands in entry_media. URL entries accept absolute http(s) links as
 * well as site-relative preset paths like /audio/… (the built-in tracks).
 * Returns null when the payload is unusable.
 */
function sanitizeMusic(m) {
  if (!m) return null;
  const type = m.type === "url" ? "url" : m.type === "upload" ? "upload" : null;
  if (!type) return null;
  const music = { type };
  if (type === "url") {
    const url = String(m.url || "").trim();
    const absoluteOk = /^https?:\/\/.{4,600}$/i.test(url);
    // Site-relative preset paths: /audio/<file> served from public/.
    const relativeOk = /^\/audio\/[A-Za-z0-9._-]{1,120}$/.test(url);
    if (!absoluteOk && !relativeOk) return null;
    music.url = url;
  }
  if (m.title != null) music.title = String(m.title).trim().slice(0, 120);
  if (m.artist != null) music.artist = String(m.artist).trim().slice(0, 120);
  return music.title || music.artist || type === "url" ? music : null;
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
 * returned so old cards keep rendering. `settings`, `music`, `likeCount`
 * and `likedByMe` are safe nulls/defaults on old rows.
 */
function rowToEntry(row, mediaRows, { likeInfo, comments } = {}) {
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
    settings: row.settings || {},
    music: row.music || null,
    likeCount: likeInfo ? toCount(likeInfo.count) : 0,
    likedByMe: likeInfo ? !!likeInfo.likedByMe : false,
    comments: (comments || []).map((c) => ({
      id: c.id,
      author: c.author,
      text: c.text,
      createdAt: c.created_at instanceof Date ? c.created_at.toISOString() : c.created_at,
    })),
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

/**
 * Load like counts (and "liked by this visitor" flags) for a set of entries.
 * Returns a Map keyed by entry_id: { count, likedByMe }.
 */
async function loadLikesForEntries(entryIds, visitor) {
  if (!entryIds.length) return new Map();
  const rows = await pool.query(
    "SELECT entry_id, count(*)::int AS count FROM entry_likes WHERE entry_id = ANY($1::text[]) GROUP BY entry_id",
    [entryIds]
  );
  const map = new Map(rows.rows.map((r) => [r.entry_id, { count: r.count, likedByMe: false }]));
  if (visitor) {
    const mine = await pool.query(
      "SELECT entry_id FROM entry_likes WHERE visitor = $1 AND entry_id = ANY($2::text[])",
      [visitor, entryIds]
    );
    for (const r of mine.rows) {
      if (!map.has(r.entry_id)) map.set(r.entry_id, { count: 0, likedByMe: false });
      map.get(r.entry_id).likedByMe = true;
    }
  }
  return map;
}

/** Load comments for a set of entries, grouped by entry_id. */
async function loadCommentsForEntries(entryIds) {
  if (!entryIds.length) return new Map();
  const rows = await pool.query(
    "SELECT id, entry_id, author, text, created_at FROM entry_comments WHERE entry_id = ANY($1::text[]) ORDER BY created_at ASC",
    [entryIds]
  );
  const map = new Map();
  for (const r of rows.rows) {
    if (!map.has(r.entry_id)) map.set(r.entry_id, []);
    map.get(r.entry_id).push(r);
  }
  return map;
}

/** Fetch entries for a journal code, with media + likes + comments attached. */
async function loadEntries(code, { visitor } = {}) {
  const entries = await pool.query(
    "SELECT * FROM entries WHERE journal_code = $1 ORDER BY entry_date DESC, created_at DESC",
    [code]
  );
  const ids = entries.rows.map((r) => r.id);
  const mediaMap = await loadMediaForEntries(ids);
  const likesMap = await loadLikesForEntries(ids, visitor);
  const commentsMap = await loadCommentsForEntries(ids);
  return entries.rows.map((r) =>
    rowToEntry(r, mediaMap.get(r.id), {
      likeInfo: likesMap.get(r.id),
      comments: commentsMap.get(r.id),
    })
  );
}

/** Journal row (+ already fetched members/entries) -> API journal object. */
function rowToJournal(row, members, entries) {
  return {
    code: row.code,
    name: row.name,
    type: row.type,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    settings: row.settings || {},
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
    res.json(rowToJournal(journal.rows[0], members.rows.map((r) => r.name), await loadEntries(code, { visitor: visitorParam(req) })));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

/** Extract the visitor id from a query param (for like state). */
function visitorParam(req) {
  const v = String(req.query.visitor || "").trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
}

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
  res.json(
    rowToJournal(
      journal.rows[0],
      members.rows.map((r) => r.name),
      await loadEntries(code, { visitor: visitorParam(req) })
    )
  );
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
    `SELECT j.code, j.name, j.type, j.created_at, j.settings,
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
      settings: r.settings || {},
      entryCount: r.entry_count,
    }))
  );
});

/**
 * Unified chronological feed across diaries: every entry from the requested
 * journals, newest first, each annotated with its diary's identity/settings.
 * Query: ?codes=A,B&visitor=<uuid>
 */
api.get("/feed", async (req, res) => {
  const codes = String(req.query.codes || "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => CODE_RE.test(c))
    .slice(0, 50);
  if (!codes.length) return res.json({ diaries: [], entries: [] });

  const journalRows = await pool.query(
    "SELECT code, name, type, settings FROM journals WHERE code = ANY($1::text[])",
    [codes]
  );
  const diaries = journalRows.rows.map((r) => ({
    code: r.code,
    name: r.name,
    type: r.type,
    settings: r.settings || {},
  }));
  const diaryMap = new Map(diaries.map((d) => [d.code, d]));

  const entryRows = await pool.query(
    `SELECT e.*, j.code AS diary_code FROM entries e
     JOIN journals j ON j.code = e.journal_code
     WHERE e.journal_code = ANY($1::text[])
     ORDER BY e.entry_date DESC, e.created_at DESC
     LIMIT 500`,
    [codes]
  );
  const ids = entryRows.rows.map((r) => r.id);
  const mediaMap = await loadMediaForEntries(ids);
  const likesMap = await loadLikesForEntries(ids, visitorParam(req));
  const commentsMap = await loadCommentsForEntries(ids);

  const entries = entryRows.rows.map((r) => ({
    ...rowToEntry(r, mediaMap.get(r.id), {
      likeInfo: likesMap.get(r.id),
      comments: commentsMap.get(r.id),
    }),
    diaryCode: r.diary_code,
    diaryName: (diaryMap.get(r.diary_code) || {}).name || "",
    diarySettings: (diaryMap.get(r.diary_code) || {}).settings || {},
  }));
  res.json({ diaries, entries });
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

/**
 * Save diary profile customization. Body: { settings } — the customization
 * JSON (avatar/cover asset ids, background, font, accent, stickers).
 */
api.patch("/journals/:code", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return fail(res, 400, "Invalid room code.");
  const settings = parseJsonField(req.body.settings);
  if (!settings) return fail(res, 400, "Settings must be a JSON object.");

  const result = await pool.query(
    `UPDATE journals SET settings = $1 WHERE code = $2 RETURNING *`,
    [JSON.stringify(settings), code]
  );
  if (result.rows.length === 0) return fail(res, 404, "No journal with that code.");
  res.json({
    code: result.rows[0].code,
    name: result.rows[0].name,
    type: result.rows[0].type,
    settings: result.rows[0].settings || {},
  });
});

/** Upload a standalone image asset (journal avatar / cover). Multipart, single file. */
api.post("/assets", (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") return fail(res, 413, "That image is over 15 MB — use a smaller one.");
      return fail(res, 500, "Upload failed — please try again.");
    }
    const file = req.file;
    if (!file) return fail(res, 400, "No file was uploaded.");
    if (!/^image\//i.test(file.mimetype)) return fail(res, 400, "Only images can be used as avatars or covers.");
    pool
      .query("INSERT INTO assets (mime_type, data) VALUES ($1, $2) RETURNING id", [file.mimetype, file.buffer])
      .then((r) => res.status(201).json({ id: r.rows[0].id, url: `/api/assets/${r.rows[0].id}` }))
      .catch(next);
  });
});

/** Serve a standalone image asset. */
api.get("/assets/:id(\\d+)", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, 400, "Invalid asset id.");

  const result = await pool.query("SELECT mime_type, data FROM assets WHERE id = $1", [id]);
  if (result.rows.length === 0) return fail(res, 404, "Asset not found.");
  const { mime_type: mimeType, data } = result.rows[0];

  res.setHeader("Content-Type", mimeType);
  res.setHeader("Content-Length", data.length);
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.status(200).end(data);
});

/**
 * Edit an entry without re-uploading its photos: text / date / reminder /
 * settings / music (URL or a new audio file). Sent as multipart/form-data
 * (fields + optional `media` audio file) or JSON. Existing visual media is
 * never touched; a new audio upload replaces any previous audio row.
 */
api.patch("/journals/:code/entries/:id", (req, res, next) => {
  const isMultipart = /^multipart\/form-data/i.test(req.headers["content-type"] || "");
  if (!isMultipart) return next();
  upload.single("media")(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") return fail(res, 413, "That file is over 15 MB.");
      return fail(res, 500, "Upload failed — please try again.");
    }
    updateEntry(req, res, req.body, req.file || null).catch(next);
  });
});
api.patch("/journals/:code/entries/:id", express.json({ limit: "12mb" }), async (req, res) => {
  await updateEntry(req, res, req.body, null);
});

/** Shared edit logic; `file` is an optional new audio upload. */
async function updateEntry(req, res, body, file) {
  const code = String(req.params.code || "").toUpperCase();
  const id = String(req.params.id || "");
  if (!CODE_RE.test(code) || !id) return fail(res, 400, "Invalid journal code or entry id.");

  const exists = await pool.query(
    "SELECT * FROM entries WHERE journal_code = $1 AND id = $2",
    [code, id]
  );
  if (exists.rows.length === 0) return fail(res, 404, "Entry not found.");
  const current = exists.rows[0];

  const author = body.author !== undefined
    ? String(body.author).trim().slice(0, 40)
    : current.author;
  const text = body.text !== undefined
    ? String(body.text).trim().slice(0, 2000)
    : current.text;
  let date = body.date !== undefined ? String(body.date) : current.entry_date;
  let reminder = body.reminder !== undefined
    ? (body.reminder ? String(body.reminder) : null)
    : current.reminder;
  if (!DATE_RE.test(date)) return fail(res, 400, "Invalid entry date.");
  if (reminder && !DATE_RE.test(reminder)) reminder = null;
  if (!text) {
    // Editing keeps media-only entries textless, but a text-only entry
    // can't have its text emptied out.
    const mediaCount = await pool.query(
      "SELECT count(*)::int AS count FROM entry_media WHERE entry_id = $1",
      [id]
    );
    if (mediaCount.rows[0].count === 0 && !current.photo) {
      return fail(res, 400, "An entry needs text, a photo, or a video.");
    }
  }
  const settings = body.settings !== undefined ? parseJsonField(body.settings) : current.settings;
  if (body.settings !== undefined && !settings) return fail(res, 400, "Settings must be a JSON object.");

  let music = current.music ? { ...current.music } : null;
  if (body.music !== undefined) {
    // Accept the JSON-parsed object, a JSON string, or an explicit clear
    // (null / empty string — JSON.stringify(null) arrives as "null").
    let parsed = body.music;
    if (typeof parsed === "string") parsed = parseJsonField(parsed);
    if (parsed === null || parsed === "" ) {
      music = null;
    } else if (typeof parsed === "object") {
      music = sanitizeMusic(parsed);
      if (!music) return fail(res, 400, "Invalid music payload.");
    } else {
      return fail(res, 400, "Invalid music payload.");
    }
  }
  if (file) {
    if (!isAudioMime(file.mimetype)) {
      return fail(res, 400, "Photos can't be changed while editing — delete and repost to swap them. Only audio may be attached here.");
    }
    if (file.size > MAX_FILE_BYTES) return fail(res, 413, "That audio file is over 15 MB.");
    music = music || { type: "upload", title: "", artist: "" };
    music.type = "upload";
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (file) {
      // A new audio upload replaces any previous audio row for this entry.
      await client.query(
        "DELETE FROM entry_media WHERE entry_id = $1 AND mime_type ILIKE 'audio/%'",
        [id]
      );
      const inserted = await client.query(
        "INSERT INTO entry_media (entry_id, mime_type, data) VALUES ($1, $2, $3) RETURNING id",
        [id, normalizeAudioMime(file.mimetype, file.originalname), file.buffer]
      );
      if (music) music.mediaId = inserted.rows[0].id;
    } else if (music && music.type === "upload" && !music.mediaId) {
      // Keep pointing at the existing audio row, if any.
      const audioRow = await client.query(
        "SELECT id FROM entry_media WHERE entry_id = $1 AND mime_type ILIKE 'audio/%' ORDER BY id LIMIT 1",
        [id]
      );
      music.mediaId = audioRow.rows.length ? audioRow.rows[0].id : null;
      if (!music.mediaId && music.type === "upload") music = null; // audio was removed
    }
    const updated = await client.query(
      `UPDATE entries SET author = $1, text = $2, entry_date = $3, reminder = $4, settings = $5, music = $6
       WHERE journal_code = $7 AND id = $8 RETURNING *`,
      [
        author,
        text,
        date,
        reminder,
        settings ? JSON.stringify(settings) : "{}",
        music ? JSON.stringify(music) : null,
        code,
        id,
      ]
    );
    await client.query("COMMIT");
    const media = await pool.query("SELECT id, mime_type FROM entry_media WHERE entry_id = $1 ORDER BY id", [id]);
    res.json(rowToEntry(updated.rows[0], media.rows));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Toggle a like for one entry. Body: { visitor }. */
api.post("/journals/:code/entries/:id/like", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  const id = String(req.params.id || "");
  const visitor = String((req.body && req.body.visitor) || "").trim();
  if (!CODE_RE.test(code) || !id) return fail(res, 400, "Invalid journal code or entry id.");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(visitor)) return fail(res, 400, "A valid visitor id is required.");

  const exists = await pool.query(
    "SELECT 1 FROM entries WHERE journal_code = $1 AND id = $2",
    [code, id]
  );
  if (exists.rows.length === 0) return fail(res, 404, "Entry not found.");

  const removed = await pool.query(
    "DELETE FROM entry_likes WHERE entry_id = $1 AND visitor = $2",
    [id, visitor]
  );
  if (removed.rowCount > 0) {
    const count = await pool.query("SELECT count(*)::int AS count FROM entry_likes WHERE entry_id = $1", [id]);
    return res.json({ liked: false, likeCount: count.rows[0].count });
  }
  await pool.query("INSERT INTO entry_likes (entry_id, visitor) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, visitor]);
  const count = await pool.query("SELECT count(*)::int AS count FROM entry_likes WHERE entry_id = $1", [id]);
  res.json({ liked: true, likeCount: count.rows[0].count });
});

/** List comments for one entry. */
api.get("/journals/:code/entries/:id/comments", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  const id = String(req.params.id || "");
  if (!CODE_RE.test(code) || !id) return fail(res, 400, "Invalid journal code or entry id.");

  const rows = await pool.query(
    "SELECT id, author, text, created_at FROM entry_comments WHERE entry_id = $1 ORDER BY created_at ASC LIMIT 200",
    [id]
  );
  res.json(
    rows.rows.map((r) => ({
      id: r.id,
      author: r.author,
      text: r.text,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    }))
  );
});

/** Add a comment to one entry. Body: { author, text }. */
api.post("/journals/:code/entries/:id/comments", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase();
  const id = String(req.params.id || "");
  const author = String((req.body && req.body.author) || "").trim().slice(0, 40);
  const text = String((req.body && req.body.text) || "").trim().slice(0, 1000);
  if (!CODE_RE.test(code) || !id) return fail(res, 400, "Invalid journal code or entry id.");
  if (!author) return fail(res, 400, "Your name is required.");
  if (!text) return fail(res, 400, "Write a little something first.");

  const exists = await pool.query(
    "SELECT 1 FROM entries WHERE journal_code = $1 AND id = $2",
    [code, id]
  );
  if (exists.rows.length === 0) return fail(res, 404, "Entry not found.");

  const inserted = await pool.query(
    "INSERT INTO entry_comments (entry_id, author, text) VALUES ($1, $2, $3) RETURNING id, author, text, created_at",
    [id, author, text]
  );
  const r = inserted.rows[0];
  res.status(201).json({
    id: r.id,
    author: r.author,
    text: r.text,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
  });
});

/* ---- entry-scoped aliases (POST /api/entries/:id/like, comments) ----
 * The canonical routes live under /journals/:code/entries/:id; these thin
 * aliases accept the same payloads for clients that only know the entry
 * id. They resolve the journal code from the DB so authorization checks
 * keep working identically. */

async function codeForEntry(id) {
  const row = await pool.query("SELECT journal_code FROM entries WHERE id = $1", [id]);
  return row.rows.length ? row.rows[0].journal_code : null;
}

/** Alias: toggle like by entry id alone. */
api.post("/entries/:id/like", async (req, res) => {
  const id = String(req.params.id || "");
  const visitor = String((req.body && req.body.visitor) || "").trim();
  if (!id) return fail(res, 400, "Invalid entry id.");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(visitor)) return fail(res, 400, "A valid visitor id is required.");
  const code = await codeForEntry(id);
  if (!code) return fail(res, 404, "Entry not found.");

  const removed = await pool.query(
    "DELETE FROM entry_likes WHERE entry_id = $1 AND visitor = $2",
    [id, visitor]
  );
  if (removed.rowCount > 0) {
    const count = await pool.query("SELECT count(*)::int AS count FROM entry_likes WHERE entry_id = $1", [id]);
    return res.json({ liked: false, likeCount: count.rows[0].count });
  }
  await pool.query("INSERT INTO entry_likes (entry_id, visitor) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, visitor]);
  const count = await pool.query("SELECT count(*)::int AS count FROM entry_likes WHERE entry_id = $1", [id]);
  res.json({ liked: true, likeCount: count.rows[0].count });
});

/** Alias: list comments by entry id alone. */
api.get("/entries/:id/comments", async (req, res) => {
  const id = String(req.params.id || "");
  if (!id) return fail(res, 400, "Invalid entry id.");
  const code = await codeForEntry(id);
  if (!code) return fail(res, 404, "Entry not found.");
  const rows = await pool.query(
    "SELECT id, author, text, created_at FROM entry_comments WHERE entry_id = $1 ORDER BY created_at ASC LIMIT 200",
    [id]
  );
  res.json(
    rows.rows.map((r) => ({
      id: r.id,
      author: r.author,
      text: r.text,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    }))
  );
});

/** Alias: add a comment by entry id alone. */
api.post("/entries/:id/comments", async (req, res) => {
  const id = String(req.params.id || "");
  if (!id) return fail(res, 400, "Invalid entry id.");
  const code = await codeForEntry(id);
  if (!code) return fail(res, 404, "Entry not found.");

  const author = String((req.body && req.body.author) || "").trim().slice(0, 40);
  const text = String((req.body && req.body.text) || "").trim().slice(0, 1000);
  if (!author) return fail(res, 400, "Your name is required.");
  if (!text) return fail(res, 400, "Write a little something first.");

  const inserted = await pool.query(
    "INSERT INTO entry_comments (entry_id, author, text) VALUES ($1, $2, $3) RETURNING id, author, text, created_at",
    [id, author, text]
  );
  const r = inserted.rows[0];
  res.status(201).json({
    id: r.id,
    author: r.author,
    text: r.text,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
  });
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
  const settings = parseJsonField(body.settings);
  const music = sanitizeMusic(parseJsonField(body.music));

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
  if (music && music.type === "upload" && !files.some((f) => isAudioMime(f.mimetype))) {
    return fail(res, 400, "Music marked as an upload, but no audio file was attached.");
  }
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
      `INSERT INTO entries (id, journal_code, author, text, entry_date, photo, reminder, settings, music)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE
         SET journal_code = EXCLUDED.journal_code,
             author = EXCLUDED.author,
             text = EXCLUDED.text,
             entry_date = EXCLUDED.entry_date,
             photo = EXCLUDED.photo,
             reminder = EXCLUDED.reminder,
             settings = EXCLUDED.settings,
             music = EXCLUDED.music
       RETURNING *`,
      [id, code, author, text, date, photo, reminder, settings ? JSON.stringify(settings) : "{}", music ? JSON.stringify(music) : null]
    );
    const entryRow = inserted.rows[0];
    // On a retried (id-conflict) upload, replace the old media set.
    await client.query("DELETE FROM entry_media WHERE entry_id = $1", [entryRow.id]);
    for (const f of files) {
      const mime = isAudioMime(f.mimetype)
        ? normalizeAudioMime(f.mimetype, f.originalname)
        : f.mimetype;
      await client.query(
        "INSERT INTO entry_media (entry_id, mime_type, data) VALUES ($1, $2, $3)",
        [entryRow.id, mime, f.buffer]
      );
    }
    // Attach uploaded audio to the entry's music metadata by mime order.
    if (music && music.type === "upload") {
      const audioRows = await client.query(
        "SELECT id FROM entry_media WHERE entry_id = $1 AND mime_type ILIKE 'audio/%' ORDER BY id LIMIT 1",
        [entryRow.id]
      );
      music.mediaId = audioRows.rows.length ? audioRows.rows[0].id : null;
      await client.query("UPDATE entries SET music = $1 WHERE id = $2", [
        JSON.stringify(music),
        entryRow.id,
      ]);
      entryRow.music = music;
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
const musicAudioExtRe = /\.(mp3|m4a|aac|wav|wave|ogg|oga|opus|flac)(\?.*)?$/i;

api.get("/media/:id(\\d+)", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return fail(res, 400, "Invalid media id.");

  const result = await pool.query("SELECT mime_type, data FROM entry_media WHERE id = $1", [id]);
  if (result.rows.length === 0) return fail(res, 404, "Media not found.");
  const { mime_type: rawMime, data } = result.rows[0];
  const size = data.length; // BYTEA arrives as Buffer

  // Audio rows (even ones stored with a broken mime before this fix) get a
  // Content-Type the <audio> element can parse metadata from; video/mp4
  // audio-only recordings common on phones are treated as audio here too.
  const isAudio = /^audio\//i.test(rawMime || "") || (musicAudioExtRe.test(req.url) && /^video\//i.test(rawMime || ""));
  const mimeType = isAudio ? normalizeAudioMime(rawMime, req.url) : rawMime;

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
