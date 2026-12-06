"use strict";

/* ============================================================
 * Shared Diary Entries — public/app.js
 *
 * Structure:
 *   1. DB        — ALL persistence (HTTP calls to our Express
 *                  + PostgreSQL backend). Nothing else touches
 *                  storage or the network.
 *   2. helpers   — pure utility functions.
 *   3. state     — in-memory session state.
 *   4. audio     — shared music player manager (one song at a time,
 *                  robust play() handling).
 *   5. actions   — user flows (create / join / add / edit / delete …).
 *   6. render    — DOM updates (feed cards, stories, timeline).
 *   7. init      — wiring & URL params.
 *
 * Local device memory (localStorage): the profile —
 * { name, current, rooms: [roomCode, …] } — plus the theme choice
 * and an anonymous visitor id used for likes. The journals and
 * entries themselves live in PostgreSQL via the API.
 * ============================================================ */

/* ============ 1. DB (storage layer — server API) ============ */

const DB = {
  PROFILE_KEY: "diaryEntries.profile.v2",
  VISITOR_KEY: "diaryEntries.visitor.v1",
  _profile: null,

  /* ---- profile (display name + joined rooms) stays local ---- */

  loadProfile() {
    if (this._profile) return this._profile;
    try {
      const parsed = JSON.parse(localStorage.getItem(this.PROFILE_KEY));
      if (parsed && Array.isArray(parsed.rooms)) {
        this._profile = parsed;
        return parsed;
      }
    } catch {
      /* ignore malformed data */
    }
    this._profile = { name: "", current: null, rooms: [] };
    return this._profile;
  },

  saveProfile() {
    localStorage.setItem(this.PROFILE_KEY, JSON.stringify(this._profile));
  },

  setCurrentRoom(code) {
    const p = this.loadProfile();
    p.current = code;
    if (code && !p.rooms.includes(code)) p.rooms.push(code);
    this.saveProfile();
    return p;
  },

  forgetRoom(code) {
    const p = this.loadProfile();
    p.rooms = p.rooms.filter((r) => r !== code);
    if (p.current === code) p.current = null;
    this.saveProfile();
    return p;
  },

  /** Stable anonymous visitor id, used for like toggles. */
  visitorId() {
    let v = localStorage.getItem(this.VISITOR_KEY);
    if (!v || !/^[A-Za-z0-9-]{8,64}$/.test(v)) {
      v = (crypto.randomUUID && crypto.randomUUID()) ||
          "v-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(this.VISITOR_KEY, v);
    }
    return v;
  },

  /* ---- HTTP plumbing ---- */

  async _request(path, options = {}) {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  },

  /* ---- journals ---- */

  /** Fetch a single journal (members + entries, photos included). */
  async getJournal(code) {
    try {
      return await this._request(
        `/api/journals/${encodeURIComponent(code)}?visitor=${encodeURIComponent(this.visitorId())}`
      );
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  },

  /** Create a journal; returns the saved journal. */
  async createJournal({ name, code, type, author }) {
    return this._request("/api/journals", {
      method: "POST",
      body: { code, name, type, author },
    });
  },

  /** Join an existing journal under a display name. */
  async joinJournal(code, name) {
    try {
      return await this._request(`/api/journals/${encodeURIComponent(code)}/join`, {
        method: "POST",
        body: { name },
      });
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  },

  /**
   * Lightweight list for the "My Journals" switcher:
   * [{ code, name, type, settings, entryCount }] — no photos.
   */
  async listJournals(codes) {
    if (!codes || !codes.length) return [];
    const qs = `?codes=${encodeURIComponent(codes.join(","))}`;
    try {
      return await this._request(`/api/journals${qs}`);
    } catch (err) {
      if (err.status === 404) return [];
      throw err;
    }
  },

  /** Save diary customization (avatar/cover/font/accent/stickers). */
  async patchJournal(code, settings) {
    return this._request(`/api/journals/${encodeURIComponent(code)}`, {
      method: "PATCH",
      body: { settings },
    });
  },

  /** Upload an image asset (avatar/cover); returns { id, url }. */
  async uploadAsset(file) {
    const form = new FormData();
    form.append("file", file, file.name || "image.jpg");
    const res = await fetch("/api/assets", { method: "POST", body: form });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) throw new Error((data && data.error) || "Upload failed.");
    return data;
  },

  /** Delete a journal everywhere. */
  async deleteJournal(code) {
    try {
      await this._request(`/api/journals/${encodeURIComponent(code)}`, { method: "DELETE" });
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  },

  /* ---- feed ---- */

  /** Unified feed across diaries: { diaries, entries } newest first. */
  async getFeed(codes) {
    if (!codes || !codes.length) return { diaries: [], entries: [] };
    const qs = `?codes=${encodeURIComponent(codes.join(","))}` +
      `&visitor=${encodeURIComponent(this.visitorId())}`;
    return this._request(`/api/feed${qs}`);
  },

  /* ---- entries ---- */

  /** Delete an entry by id. */
  async deleteEntry(code, entryId) {
    try {
      await this._request(
        `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}`,
        { method: "DELETE" }
      );
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  },

  /** Toggle like; returns { liked, likeCount }. */
  async toggleLike(code, entryId) {
    return this._request(
      `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}/like`,
      { method: "POST", body: { visitor: this.visitorId() } }
    );
  },

  /** List comments for an entry. */
  async listComments(code, entryId) {
    return this._request(
      `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}/comments`
    );
  },

  /** Add a comment; returns the created comment. */
  async addComment(code, entryId, { author, text }) {
    return this._request(
      `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}/comments`,
      { method: "POST", body: { author, text } }
    );
  },

  /** Edit an entry (JSON fields only; audio file goes through multipart). */
  async patchEntry(code, entryId, body) {
    return this._request(
      `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}`,
      { method: "PATCH", body }
    );
  },

  /** Edit an entry with a new audio file upload (multipart). */
  async patchEntryWithMedia(code, entryId, fields, audioFile) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null) form.append(k, v);
    }
    if (audioFile) form.append("media", audioFile, audioFile.name || "song.mp3");
    const res = await fetch(
      `/api/journals/${encodeURIComponent(code)}/entries/${encodeURIComponent(entryId)}`,
      { method: "PATCH", body: form }
    );
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) throw new Error((data && data.error) || `Update failed (${res.status})`);
    return data;
  },
};

/* ============ 2. helpers ============ */

const $ = (sel) => document.querySelector(sel);

/** Generate a 6-character unambiguous room code (no 0/O/1/I). */
function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = new Uint32Array(6);
  crypto.getRandomValues(bytes);
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code;
}

/** Random entry id (client-side; server treats it as unique key). */
function eId() {
  return "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** Local YYYY-MM-DD for <input type="date"> defaults. */
function todayStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/** Pretty label: "2026-12-01" -> "Dec 1, 2026". */
function prettyDate(str) {
  if (!str) return "";
  const d = new Date(str + "T12:00:00");
  if (isNaN(d)) return str;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Short relative label from an ISO timestamp: "2h ago". */
function prettyTimeAgo(iso) {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (isNaN(t)) return "";
  const diff = Date.now() - t;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return "";
}

/** Timestamp label combining the entry date and posting time. */
function postTimestamp(entry) {
  const ago = prettyTimeAgo(entry.createdAt);
  const day = prettyDate(entry.date);
  return ago && entry.createdAt && entry.createdAt.slice(0, 10) === entry.date
    ? ago
    : `${day}${ago ? " · " + ago : ""}`;
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

/** Parse ?room=ABC123 (case-insensitive). */
function roomFromUrl() {
  const p = new URLSearchParams(location.search);
  const raw = p.get("room");
  return raw ? raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) : "";
}

/** Downscale + compress an image to a JPEG Blob (max width, quality). */
async function compressImage(file, maxDim = 1000, quality = 0.8) {
  const bitmap = await createImageBitmap(file);
  let { width, height } = bitmap;
  if (width > maxDim || height > maxDim) {
    const scale = Math.min(maxDim / width, maxDim / height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  return new Promise((resolve) =>
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality)
  );
}

/** Format a byte count for the "too large" warnings. */
function prettyBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2600);
}

/** Show a friendly message when the server can't be reached. */
async function safeAwait(promise) {
  try {
    return await promise;
  } catch (err) {
    console.error(err);
    toast(
      err.message && /failed to fetch|network/i.test(err.message)
        ? "⚠️ Can't reach the server — check your connection and retry."
        : `⚠️ ${err.message || "Something went wrong."}`
    );
    throw err;
  }
}

/* ---- customization constants ---- */

const FONT_CHOICES = [
  { id: "sans", label: "Sans" },
  { id: "serif", label: "Serif" },
  { id: "hand", label: "Handwriting" },
  { id: "mono", label: "Monospace" },
  { id: "retro", label: "Retro" },
];

const ACCENT_CHOICES = ["", "#1D8A4E", "#DD2A7B", "#515BD4", "#E6A100", "#0D0D0D"];

/** Profile surface finishes applied across the diary profile page. */
const FINISH_CHOICES = [
  { id: "matte", label: "Clean Matte" },
  { id: "grainy", label: "Analog Film Grain" },
  { id: "shiny", label: "Glossy Sheen" },
  { id: "paper", label: "Editorial Paper" },
  { id: "gradient", label: "Soft Gradient" },
  { id: "dots", label: "Notebook Dot Grid" },
  { id: "grid", label: "Fine Graph Lines" },
  { id: "stripes", label: "Subtle Diagonal Stripes" },
  { id: "aurora", label: "Soft Aurora Glow" },
];

/** Legacy finish ids from before the expanded set; remapped on load. */
const FINISH_ALIASES = { clean: "matte" };

const AVATAR_SHAPE_CHOICES = [
  { id: "circle", label: "Classic Circle" },
  { id: "squircle", label: "Soft Squircle" },
  { id: "square", label: "Sharp Square" },
  { id: "double-ring", label: "Double Outline Ring" },
  { id: "halo", label: "Accent Glow Ring" },
];

const TILE_STYLE_CHOICES = [
  { id: "vsco", label: "Sharp 0px" },
  { id: "rounded", label: "Soft 10px" },
  { id: "polaroid", label: "Polaroid Frame" },
  { id: "film", label: "Dark Film Border" },
];

const HEADER_ALIGN_CHOICES = [
  { id: "center", label: "Centered Editorial" },
  { id: "left", label: "Left-Aligned Magazine" },
];
const TEXT_COLOR_CHOICES = ["", "#6E6E6E", "#8134AF", "#DD2A7B", "#1D8A4E", "#0D63C6"];
const TINT_CHOICES = ["", "#FDF6E3", "#FDE8F0", "#E8F4FD", "#F0F9F0", "#F5EEF8", "#101012"];
const BG_CHOICES = [
  { value: "", label: "Default" },
  { value: "linear-gradient(135deg, #F58529, #DD2A7B)", label: "Sunset" },
  { value: "linear-gradient(135deg, #515BD4, #8134AF)", label: "Dusk" },
  { value: "linear-gradient(135deg, #1D8A4E, #5BB98C)", label: "Mint" },
  { value: "linear-gradient(135deg, #0D0D0D, #3A3A3A)", label: "Noir" },
  { value: "#FDF6E3", label: "Cream" },
  { value: "#E8F4FD", label: "Sky" },
];

const STICKER_CHOICES = ["✨", "🌙", "⭐", "💫", "🌸", "🌿", "🔥", "🎧", "📷", "💌", "🫶", "🐚"];

const FILTERS = [
  { id: "", label: "Original" },
  { id: "warm", label: "Warm" },
  { id: "vintage", label: "Vintage" },
  { id: "film", label: "Film" },
  { id: "bw", label: "B&W" },
  { id: "fade", label: "Fade" },
  { id: "vivid", label: "Vivid" },
  { id: "sepia", label: "Sepia" },
];

/* Four built-in, always-playable ambient loops bundled in public/audio/.
 * Picked with one tap from the composer's Link tab. */
const PRESET_TRACKS = [
  { url: "/audio/golden-hour-loop.wav", title: "Golden Hour", artist: "SDE Ambient" },
  { url: "/audio/midnight-rain-loop.wav", title: "Midnight Rain", artist: "SDE Ambient" },
  { url: "/audio/ocean-static-loop.wav", title: "Ocean Static", artist: "SDE Ambient" },
  { url: "/audio/paper-hearts-loop.wav", title: "Paper Hearts", artist: "SDE Ambient" },
];

/** Direct-audio-file check for pasted links. A webpage (YouTube, Spotify,
 *  etc.) link fails this and gets a clear validation toast. */
const AUDIO_EXT_RE = /\.(mp3|m4a|aac|wav|wave|ogg|oga|opus|flac)(\?.*)?$/i;
const PAGE_LINK_RE = /^https?:\/\/(www\.)?(youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|music\.apple\.com|tidal\.com|bandcamp\.com|pandora\.com|deezer\.com|instagram\.com|facebook\.com|twitter\.com|x\.com|tiktok\.com)/i;

function validateAudioUrl(url) {
  if (/^\/audio\/[A-Za-z0-9._-]+$/.test(url)) return null; // built-in preset
  if (!/^https?:\/\//i.test(url)) return "That link doesn't start with http:// or https://";
  if (PAGE_LINK_RE.test(url)) {
    return "That's a webpage link, not an audio file — right-click the song file and copy its direct link (ending in .mp3, .m4a, .wav or .ogg).";
  }
  if (!AUDIO_EXT_RE.test(url)) {
    return "That link doesn't look like a direct audio file — it should end in .mp3, .m4a, .wav or .ogg. YouTube/Spotify pages can't be played here.";
  }
  return null;
}

/** Initials for avatar fallbacks (letters only, so "Summer 2026" -> "Su"). */
function initialsOf(name) {
  const letters = (name || "")
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z]/g, ""))
    .filter(Boolean);
  const first = letters[0] || "S";
  const second = letters[1] ? letters[1][0] : first[1] || "";
  return ((first[0] || "S") + second).toUpperCase() || "S";
}

/** Visual (image/video) media of an entry, in display order. */
function visualMedia(entry) {
  const items = [];
  if (entry.photo) items.push({ mimeType: "image/jpeg", url: entry.photo, legacy: true });
  for (const m of entry.media || []) {
    if (m.mimeType && /^(image|video)\//.test(m.mimeType)) items.push(m);
  }
  return items;
}

/** Resolve the audio source URL for an entry's music, or null. */
function musicSource(entry) {
  const m = entry.music;
  if (!m) return null;
  if (m.type === "url" && m.url) return m.url;
  if (m.type === "upload" && m.mediaId) return `/api/media/${m.mediaId}`;
  return null;
}

/** The filter for slide i: per-media filters win, else the entry-wide one. */
function slideFilter(entry, index) {
  const s = entry.settings || {};
  if (Array.isArray(s.mediaFilters) && s.mediaFilters[index]) return s.mediaFilters[index];
  if (s.photoFilter) return s.photoFilter;
  return "";
}

/* ============ 3. state ============ */

const state = {
  room: "",        // current journal code ("" when on Home)
  name: "",        // current display name
  media: [],       // pending files in the composer: { file, kind, previewUrl, filter }
  music: null,     // pending music in the composer: { type, file?, url?, title, artist }
  musicSource: "none", // composer tab: upload | url | none
  entryStyle: {},  // pending per-entry style: { font, textColor, tint, stickers, mediaFilters, photoFilter }
  editEntry: null, // entry being edited in the composer, or null for create
  journal: null,   // cached journal object (entries included)
  feed: null,      // cached { diaries, entries } for the Home feed
  profile: DB.loadProfile(),
  filter: "all",   // timeline filter tab: all | media
  commentsFor: null, // { code, entryId } for the open comments modal
  theme: document.documentElement.dataset.theme || "light",
};

/* ============ 4. audio (shared music player manager) ============ */

/**
 * One <audio> element for the whole app so starting one song stops
 * the previous one. play() is only ever called from a click handler
 * (user gesture), with full rejection handling — the old Throwback
 * had no audio path at all, and autoplay/suspended-context issues
 * are handled here.
 */
const AudioManager = {
  el: null,
  currentKey: null,
  _uiUpdater: null,

  _ensure() {
    if (this.el) return this.el;
    const el = document.createElement("audio");
    el.preload = "metadata";
    // No crossOrigin: plain media playback needs no CORS, and demanding it
    // would silence hosts that don't send CORS headers.
    el.volume = 1;
    el.muted = false;
    el.addEventListener("error", () => {
      const code = el.error && el.error.code;
      // code 4 (MEDIA_ERR_SRC_NOT_SUPPORTED) fires when the source can't be
      // decoded or the mime type is wrong; 1/2 are loading/network issues.
      toast(
        code === 4
          ? "⚠️ That song's format couldn't be played — try an MP3, M4A, WAV or OGG file."
          : "⚠️ Couldn't load that song — check the file or link."
      );
      this.stop();
    });
    // Duration arrives with metadata; push it into the time label right
    // away so the player never idles at 0:00 / 0:00.
    el.addEventListener("loadedmetadata", () => {
      if (this._ui && this._ui.timeLabel) {
        const dur = el.duration && isFinite(el.duration) ? el.duration : 0;
        this._ui.timeLabel.textContent = `${fmtTime(el.currentTime)} / ${fmtTime(dur)}`;
      }
    });
    document.body.appendChild(el);
    this.el = el;
    return el;
  },

  /** Any suspended AudioContext (created before a gesture) is resumed
   *  before we play, per the Web Audio unlock requirement. */
  async resumeContext() {
    try {
      if (typeof AudioContext !== "undefined" && AudioContext._shared && AudioContext._shared.state === "suspended") {
        await AudioContext._shared.resume();
      }
    } catch {
      /* context resume is best-effort */
    }
  },

  /** Toggle playback for a music source; returns "playing" | "paused". */
  async toggle(key, src, ui) {
    const el = this._ensure();
    if (this.currentKey === key && !el.paused) {
      el.pause();
      this._unmarkPlaying();
      return "paused";
    }
    return this.play(key, src, ui);
  },

  async play(key, src, ui) {
    const el = this._ensure();
    await this.resumeContext();
    // currentKey alone decides whether to reload: el.src resolves relative
    // URLs to absolute, so string-comparing it would restart every time.
    if (this.currentKey !== key) {
      el.src = src;
      this.currentKey = key;
    }
    el.muted = false; // never let a stale mute silence the next song
    this._markPlaying(ui);
    try {
      await el.play();
      return "playing";
    } catch (err) {
      // NotAllowedError = browser blocked playback (rare here — we're
      // inside a click); AbortError = a rapid source swap. Anything
      // else (network/format) surfaces as a load error above.
      this._unmarkPlaying();
      if (err && err.name === "NotAllowedError") {
        toast("Tap the play button once to allow sound.");
      } else if (err && err.name !== "AbortError") {
        toast("⚠️ Couldn't play that song — " + (err.message || "try another one."));
      }
      return "paused";
    }
  },

  stop() {
    if (this.el) {
      this.el.pause();
      this.el.removeAttribute("src");
      this.el.load();
    }
    this.currentKey = null;
    this._unmarkPlaying();
  },

  _markPlaying(ui) {
    this._unmarkPlaying();
    if (!ui) return;
    const btn = ui.playBtn;
    if (btn) {
      btn.classList.add("playing");
      btn.innerHTML = ICONS.pause;
    }
    if (this.currentKey) {
      const panelBtn = document.querySelector(
        `.bar-btn[data-action="music"][data-music-key="${CSS.escape(this.currentKey)}"]`
      );
      if (panelBtn) panelBtn.classList.add("playing");
    }
    this._bindUi(ui);
  },

  _unmarkPlaying() {
    document.querySelectorAll(".music-play.playing").forEach((b) => {
      b.classList.remove("playing");
      b.innerHTML = ICONS.play;
    });
    document.querySelectorAll(".bar-btn.playing").forEach((b) => b.classList.remove("playing"));
    this._ui = null;
    clearInterval(this._uiUpdater);
    this._uiUpdater = null;
  },

  _bindUi(ui) {
    this._ui = ui;
    const el = this.el;
    if (ui.progressFill) {
      const update = () => {
        if (!this._ui) return;
        const dur = el.duration && isFinite(el.duration) ? el.duration : 0;
        const pct = dur ? Math.min(100, (el.currentTime / dur) * 100) : 0;
        this._ui.progressFill.style.width = pct + "%";
        if (this._ui.timeLabel) {
          this._ui.timeLabel.textContent = `${fmtTime(el.currentTime)} / ${fmtTime(dur)}`;
        }
      };
      update();
      clearInterval(this._uiUpdater);
      this._uiUpdater = setInterval(update, 500);
      el.ontimeupdate = null; // interval drives updates; simpler and cheaper
      el.onended = () => this._unmarkPlaying();
      if (ui.progressBar) {
        ui.progressBar.onclick = (e) => {
          const rect = ui.progressBar.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          const dur = el.duration && isFinite(el.duration) ? el.duration : 0;
          if (dur) el.currentTime = ratio * dur;
        };
      }
    }
  },
};

function fmtTime(seconds) {
  if (!seconds || !isFinite(seconds)) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/* ---- shared inline SVG icons ---- */

const ICONS = {
  play: `<svg viewBox="0 0 16 16"><path d="M4 2.2v11.6l9-5.8z"/></svg>`,
  pause: `<svg viewBox="0 0 16 16"><rect x="4" y="2.5" width="3" height="11"/><rect x="9" y="2.5" width="3" height="11"/></svg>`,
  heart: `<svg viewBox="0 0 24 24"><path d="M12 20.5C7 16.5 3.5 13.2 3.5 9.6 3.5 7 5.5 5 8 5c1.6 0 3 .8 4 2.1C13 5.8 14.4 5 16 5c2.5 0 4.5 2 4.5 4.6 0 3.6-3.5 6.9-8.5 10.9z"/></svg>`,
  comment: `<svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4V5z"/></svg>`,
  music: `<svg viewBox="0 0 24 24"><path d="M9 18.5V6l10-2v12.5"/><circle cx="6.5" cy="18.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/></svg>`,
  filter: `<svg viewBox="0 0 24 24"><circle cx="9" cy="9" r="6"/><path d="M12 12l7 7"/><path d="M15 9l4 4-2 2-4-4"/></svg>`,
  wand: `<svg viewBox="0 0 24 24"><path d="M4 20l10-10"/><path d="M14 4l1.5 3.5L19 9l-3.5 1.5L14 14l-1.5-3.5L9 9l3.5-1.5L14 4z"/><path d="M19 15l.8 1.7L21.5 17.5l-1.7.8L19 20l-.8-1.7-1.7-.8 1.7-.8L19 15z"/></svg>`,
  share: `<svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="M7 8l5-5 5 5"/><path d="M5 13v7h14v-7"/></svg>`,
  edit: `<svg viewBox="0 0 24 24"><path d="M4 20h4L20 8l-4-4L4 16v4z"/><path d="M13 7l4 4"/></svg>`,
  trash: `<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/></svg>`,
};

/* ============ 5. actions ============ */

async function handleCreate(e) {
  e.preventDefault();
  const name = $("#create-your-name").value.trim();
  const jname = $("#create-name").value.trim();
  const type = document.querySelector("input[name=type]:checked").value;
  if (!name || !jname) return;

  const code = makeRoomCode();
  try {
    await safeAwait(DB.createJournal({ name: jname, code, type, author: name }));
  } catch {
    return;
  }
  state.profile.name = name;
  await enterRoom(code, name, { fresh: true });
}

/* ---- create-journal modal (works from any screen) ---- */

function openCreateModal() {
  const p = state.profile;
  $("#modal-create-name").value = "";
  $("#modal-create-your-name").value = p.name || "";
  $("#modal-create-error").classList.add("hidden");
  $("#modal-create-error").textContent = "";
  closeSwitcher();
  $("#create-modal").classList.remove("hidden");
  const first = $("#modal-create-name");
  if (first) first.focus();
}

function closeCreateModal() {
  $("#create-modal").classList.add("hidden");
}

async function handleCreateModal(e) {
  e.preventDefault();
  const jname = $("#modal-create-name").value.trim();
  const name = $("#modal-create-your-name").value.trim();
  const type = document.querySelector("input[name=modal-type]:checked").value;
  const errEl = $("#modal-create-error");

  if (!jname) {
    errEl.textContent = "Give your journal a name first.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!name) {
    errEl.textContent = "Add your display name so friends know who's posting.";
    errEl.classList.remove("hidden");
    return;
  }

  const btn = $("#btn-modal-create");
  btn.disabled = true;
  btn.textContent = "Creating…";
  try {
    const code = makeRoomCode();
    await safeAwait(DB.createJournal({ name: jname, code, type, author: name }));
    state.profile.name = name;
    closeCreateModal();
    // enterRoom saves the journal to the local rooms list, renders it and
    // switches to the journal screen.
    await enterRoom(code, name, { fresh: true });
  } catch {
    /* toast already shown */
  } finally {
    btn.disabled = false;
    btn.textContent = "Create journal";
  }
}

/* ---- join-journal modal (works from any screen) ---- */

/** Open the Join Journal modal; `prefillCode` comes from ?room= links. */
function openJoinModal(prefillCode = "") {
  $("#modal-join-code").value = (prefillCode || "").toUpperCase();
  $("#modal-join-name").value = state.profile.name || state.name || "";
  const errEl = $("#modal-join-error");
  errEl.classList.add("hidden");
  errEl.textContent = "";
  closeSwitcher();
  $("#join-modal").classList.remove("hidden");
  const focusEl = $("#modal-join-name");
  if (focusEl && prefillCode) focusEl.focus(); // code already filled: type a name
  else if ($("#modal-join-code")) $("#modal-join-code").focus();
}

function closeJoinModal() {
  $("#join-modal").classList.add("hidden");
}

async function handleJoinModal(e) {
  e.preventDefault();
  const code = $("#modal-join-code").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const name = $("#modal-join-name").value.trim();
  const errEl = $("#modal-join-error");

  const showError = (msg) => {
    errEl.textContent = msg;
    errEl.classList.remove("hidden");
  };

  if (!/^[A-Z0-9]{6}$/.test(code)) {
    showError("Journal codes are 6 characters — check the code with your friend.");
    return;
  }
  if (!name) {
    showError("Add your display name so friends know who's posting.");
    return;
  }

  const btn = $("#btn-modal-join");
  btn.disabled = true;
  btn.textContent = "Joining…";
  try {
    const journal = await safeAwait(DB.joinJournal(code, name));
    if (!journal) {
      showError("Hmm, we couldn't find a journal with that code 🤔 Double-check it with your friend.");
      return;
    }
    errEl.classList.add("hidden");
    state.profile.name = name;
    closeJoinModal();
    await enterRoom(code, name);
    toast(`Joined “${journal.name}” 🎉`);
  } catch {
    /* toast already shown */
  } finally {
    btn.disabled = false;
    btn.textContent = "Join journal";
  }
}

async function handleJoin(e) {
  e.preventDefault();
  const code = $("#join-code").value.trim().toUpperCase();
  const name = $("#join-name").value.trim();
  const errEl = $("#join-error");

  if (!code) {
    errEl.textContent = "Please enter the 6-character room code.";
    errEl.classList.remove("hidden");
    return;
  }

  let journal;
  try {
    journal = await safeAwait(DB.joinJournal(code, name));
  } catch {
    return;
  }
  if (!journal) {
    errEl.textContent = "Hmm, we couldn't find a journal with that code 🤔";
    errEl.classList.remove("hidden");
    return;
  }
  errEl.classList.add("hidden");
  state.profile.name = name;
  await enterRoom(code, name);
}

/** Switch to (open) a journal. Safe to call for create/join/switch. */
async function enterRoom(code, name, { fresh = false } = {}) {
  AudioManager.stop();
  let journal;
  try {
    journal = await safeAwait(DB.getJournal(code));
  } catch {
    return;
  }
  if (!journal) return;
  state.room = code;
  state.name = name || state.profile.name;
  state.journal = journal;
  state.profile = DB.setCurrentRoom(code);
  renderJournal();
  showScreen("journal");
  closeSwitcher();
  // Automatic once-a-day reminder popup for this journal's entries.
  maybeShowReminderPopup();
  if (fresh) toast("Journal created 🎉 Copy the link & share it!");
}

async function goHome() {
  AudioManager.stop();
  state.room = "";
  state.name = state.profile.name || "";
  state.journal = null;
  state.profile.current = null;
  DB.saveProfile();
  await renderHome();
  showScreen("home");
  closeSwitcher();
  if (roomFromUrl() && location.search) {
    history.replaceState(null, "", location.pathname);
  }
}

async function copyText(url, message) {
  try {
    await navigator.clipboard.writeText(url);
    toast(message);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(message);
    } catch {
      toast("Copy failed — link: " + url);
    }
    ta.remove();
  }
}

async function copyInviteLink() {
  if (!state.room) {
    toast("Open a journal first — then this copies its invite link.");
    return;
  }
  const url = `${location.origin}${location.pathname}?room=${state.room}`;
  await copyText(url, "Invite link copied");
}

/* ---- theme ---- */

function setTheme(theme, { persist = true } = {}) {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  if (persist) {
    try {
      localStorage.setItem("diaryEntries.theme", theme);
    } catch {
      /* private mode */
    }
  }
}

function toggleTheme() {
  setTheme(state.theme === "dark" ? "light" : "dark");
}

/* ---- composer modal ---- */

/**
 * New Entry from the shared rail / bottom nav: inside a journal it opens
 * the composer straight away; on the Home feed the user hasn't picked a
 * journal yet, so a small picker asks which of their journals to post to
 * (or offers to create/join one first).
 */
function openComposerSmart() {
  if (state.room && state.journal) {
    openComposer();
    return;
  }
  const rooms = state.profile.rooms || [];
  if (!rooms.length) {
    toast("Create or join a journal first, then post your first memory ✨");
    openCreateModal();
    return;
  }
  openJournalPickerForEntry();
}

/** Ask which journal a new entry belongs to (Home-feed context). */
async function openJournalPickerForEntry() {
  let journals = [];
  try {
    journals = await DB.listJournals(state.profile.rooms);
  } catch {
    /* offline: fall back to raw codes */
    journals = state.profile.rooms.map((code) => ({ code, name: code, entryCount: 0, type: "shared", settings: {} }));
  }
  if (!journals.length) {
    toast("Create or join a journal first, then post your first memory ✨");
    return;
  }

  const wrap = document.createElement("div");
  wrap.id = "entry-target-modal";
  wrap.className = "modal";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.innerHTML = `
    <div class="modal-card">
      <button class="modal-close" type="button" aria-label="Close">✕</button>
      <p class="modal-kicker">POST TO WHICH JOURNAL?</p>
      <ul class="journals-list"></ul>
    </div>`;
  const list = wrap.querySelector("ul");
  for (const j of journals) {
    const li = document.createElement("li");
    li.className = "journal-row";
    li.innerHTML = `
      <span class="journal-row-icon" aria-hidden="true">${initialsOf(j.name)}</span>
      <span class="journal-row-info">
        <p class="journal-row-title">${escapeHtml(j.name)}</p>
        <span class="journal-row-meta">
          <span class="badge">${j.type === "private" ? "Private" : "Shared"}</span>
          <span class="journal-row-code">${j.code}</span>
        </span>
      </span>`;
    li.addEventListener("click", () => {
      // Enter the journal silently, then open the composer for it.
      enterRoom(j.code, state.profile.name || state.name || "", {}).then(() => openComposer());
      wrap.remove();
    });
    list.appendChild(li);
  }
  wrap.querySelector(".modal-close").addEventListener("click", () => wrap.remove());
  wrap.addEventListener("click", (e) => {
    if (e.target === wrap) wrap.remove();
  });
  document.body.appendChild(wrap);
}

function resetComposerState() {
  state.media = [];
  state.music = null;
  state.musicSource = "none";
  state.entryStyle = {};
  state.editEntry = null;
}

function openComposer(entry = null) {
  resetComposerState();
  state.editEntry = entry;

  $("#composer-title").textContent = entry ? "EDIT ENTRY" : "NEW ENTRY";
  $("#btn-save-entry").textContent = entry ? "Save Changes" : "Post Entry";
  $("#entry-author").value = entry ? entry.author : (state.name || "");
  $("#entry-text").value = entry ? entry.text : "";
  $("#entry-date").value = entry ? entry.date : todayStr();
  $("#entry-reminder").value = (entry && entry.reminder) || "";
  $("#photo-label").textContent = entry
    ? "Photos can't be changed while editing"
    : "Add photos / video";
  $("#photo-previews").innerHTML = entry
    ? visualMedia(entry).map((m) =>
        `<div class="preview-item"><img src="${m.url}" alt="Existing photo"></div>`
      ).join("")
    : "";
  if (entry) $("#photo-label").classList.add("disabled");

  // Music
  const m = entry && entry.music;
  state.musicSource = m ? (m.type === "url" ? "url" : "upload") : "none";
  $("#music-title").value = m ? (m.title || "") : "";
  $("#music-artist").value = m ? (m.artist || "") : "";
  $("#music-url").value = m && m.type === "url" ? (m.url || "") : "";
  $("#music-file-name").textContent =
    m && m.type === "upload" ? "Current song: " + (m.title || "attached audio") : "";

  // Style
  const s = (entry && entry.settings) || {};
  state.entryStyle = {
    font: s.font || "",
    textColor: s.textColor || "",
    tint: s.tint || "",
    stickers: Array.isArray(s.stickers) ? [...s.stickers] : [],
    mediaFilters: Array.isArray(s.mediaFilters) ? [...s.mediaFilters] : [],
    photoFilter: s.photoFilter || "",
  };

  renderComposerChoices();
  setMusicSourceTab(state.musicSource);
  $("#composer-modal").classList.remove("hidden");
}

function closeComposer() {
  $("#composer-modal").classList.add("hidden");
  resetComposerState();
  renderMediaPreviews();
  $("#photo-label").classList.remove("disabled");
}

/* ---- journal switching & removal ---- */

function openSwitcher() {
  if (!state.profile.rooms.length) {
    // No journals yet: offer both paths instead of a dead Home redirect.
    openCreateModal();
    return;
  }
  renderJournalList($("#switcher-list"), { inModal: true });
  $("#switcher-modal").classList.remove("hidden");
}

function closeSwitcher() {
  $("#switcher-modal").classList.add("hidden");
}

/** Remove a journal from my list (and, on the server, the journal itself). */
async function removeJournal(code) {
  let journal;
  try {
    journal = await safeAwait(DB.getJournal(code));
  } catch {
    return;
  }
  const n = journal ? journal.entries.length : 0;
  const label = n === 1 ? "1 memory" : `${n} memories`;
  const isMineAlone = !journal || journal.type === "private" || (journal.members && journal.members.length <= 1);
  const what = isMineAlone ? "delete" : "leave";
  const ok = confirm(
    what === "delete"
      ? `Remove “${journal ? journal.name : code}”? This permanently deletes the journal and its ${label} for everyone.`
      : `Leave “${journal.name}”? Its ${label} will stay on the server for your friends; it just leaves your list.`
  );
  if (!ok) return;

  if (journal) {
    try {
      await safeAwait(DB.deleteJournal(code));
    } catch {
      return;
    }
  }
  state.profile = DB.forgetRoom(code);

  if (state.room === code) {
    state.room = "";
    state.journal = null;
    await goHome();
    closeSwitcher();
  } else {
    await renderHome();
    if (!$("#switcher-modal").classList.contains("hidden")) {
      renderJournalList($("#switcher-list"), { inModal: true });
    }
  }
  toast("Journal removed 🗑️");
}

/* ---- media upload (composer) ---- */

const MAX_MEDIA = 5;
const MAX_VIDEO_BYTES = 15 * 1024 * 1024; // server enforces the same limit
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

async function handleMediaPick(e) {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  if (!files.length) return;

  const room = MAX_MEDIA - state.media.length;
  if (room <= 0) {
    toast(`That's already ${MAX_MEDIA} files — remove one first 🙂`);
    return;
  }
  if (files.length > room) {
    toast(`Only ${room} more can be added (max ${MAX_MEDIA} per memory).`);
  }

  for (const file of files.slice(0, room)) {
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
      toast(`“${file.name}” isn't a photo or video 🤔`);
      continue;
    }
    try {
      if (file.type.startsWith("image/")) {
        // Compress phone photos in the browser so uploads are quick.
        const blob = await compressImage(file);
        state.media.push({
          kind: "image",
          file: new File([blob], "photo.jpg", { type: "image/jpeg" }),
          previewUrl: URL.createObjectURL(blob),
          filter: "",
        });
      } else {
        if (file.size > MAX_VIDEO_BYTES) {
          toast(
            `“${file.name}” is ${prettyBytes(file.size)} — videos need to be under 15 MB 🎬`
          );
          continue;
        }
        state.media.push({
          kind: "video",
          file,
          previewUrl: URL.createObjectURL(file),
          filter: "",
        });
      }
    } catch {
      toast(`Couldn't read “${file.name}” — try another one.`);
    }
  }
  renderMediaPreviews();
}

function removePendingMedia(index) {
  const item = state.media[index];
  if (item) URL.revokeObjectURL(item.previewUrl);
  state.media.splice(index, 1);
  state.entryStyle.mediaFilters = state.entryStyle.mediaFilters || [];
  state.entryStyle.mediaFilters.splice(index, 1);
  renderMediaPreviews();
}

function clearMedia() {
  for (const m of state.media) URL.revokeObjectURL(m.previewUrl);
  state.media = [];
  state.entryStyle.mediaFilters = [];
  renderMediaPreviews();
  $("#entry-photo").value = "";
}

function renderMediaPreviews() {
  const wrap = $("#photo-previews");
  if (!wrap) return;
  wrap.innerHTML = "";

  if (state.editEntry) {
    // While editing, show the existing (immutable) photos.
    for (const m of visualMedia(state.editEntry)) {
      const div = document.createElement("div");
      div.className = "preview-item";
      const img = document.createElement("img");
      img.src = m.url;
      if (slideFilter(state.editEntry, visualMedia(state.editEntry).indexOf(m))) {
        img.dataset.filter = slideFilter(state.editEntry, visualMedia(state.editEntry).indexOf(m));
      }
      div.appendChild(img);
      wrap.appendChild(div);
    }
    return;
  }

  state.media.forEach((m, i) => {
    const div = document.createElement("div");
    div.className = "preview-item";
    const mediaEl = document.createElement(m.kind === "video" ? "video" : "img");
    mediaEl.src = m.previewUrl;
    if (m.filter) mediaEl.dataset.filter = m.filter;
    if (m.kind === "video") {
      mediaEl.muted = true;
      mediaEl.playsInline = true;
      mediaEl.preload = "metadata";
    }
    mediaEl.alt = "Preview";
    div.appendChild(mediaEl);
    if (m.kind === "video") {
      const badge = document.createElement("span");
      badge.className = "preview-badge";
      badge.textContent = "video";
      div.appendChild(badge);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preview-remove";
    btn.textContent = "✕";
    btn.title = "Remove";
    btn.setAttribute("aria-label", `Remove ${m.kind} ${i + 1}`);
    btn.addEventListener("click", () => removePendingMedia(i));
    div.appendChild(btn);
    wrap.appendChild(div);
  });

  const picker = $("#filter-picker");
  if (picker) {
    const hasImages = state.media.some((m) => m.kind === "image");
    picker.classList.toggle("hidden", !hasImages);
    renderFilterChips();
  }
}

/* ---- per-photo filter picker ---- */

function renderFilterChips() {
  const wrap = $("#filter-chips");
  if (!wrap) return;
  wrap.innerHTML = "";
  const firstImageIndex = state.media.findIndex((m) => m.kind === "image");
  const currentFilter =
    firstImageIndex >= 0 ? (state.media[firstImageIndex].filter || "") : "";
  for (const f of FILTERS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "filter-chip" + (f.id === currentFilter ? " active" : "");
    btn.textContent = f.label;
    btn.addEventListener("click", () => {
      // Apply the chosen filter to every pending image (per-image filters
      // stay possible for power users via the API, but the picker is
      // entry-wide for simplicity).
      for (const m of state.media) if (m.kind === "image") m.filter = f.id;
      renderMediaPreviews();
    });
    wrap.appendChild(btn);
  }
}

/* ---- composer music ---- */

function setMusicSourceTab(source) {
  state.musicSource = source;
  document.querySelectorAll("#music-source-tabs button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.source === source);
  });
  $("#music-upload-panel").classList.toggle("hidden", source !== "upload");
  $("#music-url-panel").classList.toggle("hidden", source !== "url");
  if (source === "none") {
    state.music = null;
    $("#music-file-name").textContent = "";
    $("#music-url").value = "";
  }
  if (source === "url") renderPresetTracks();
}

/** One-tap built-in track chips in the composer's Link tab. */
function renderPresetTracks() {
  const wrap = $("#preset-tracks");
  if (!wrap) return;
  wrap.innerHTML = "";
  const currentUrl = ($("#music-url").value || "").trim();
  for (const t of PRESET_TRACKS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-track" + (currentUrl === t.url ? " active" : "");
    btn.innerHTML = `<span class="preset-track-title">${escapeHtml(t.title)}</span><span class="preset-track-artist">${escapeHtml(t.artist)}</span>`;
    btn.addEventListener("click", () => {
      $("#music-url").value = t.url;
      $("#music-title").value = t.title;
      $("#music-artist").value = t.artist;
      renderPresetTracks();
      toast(`♪ ${t.title} selected`);
    });
    wrap.appendChild(btn);
  }
}

async function handleAudioPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (!file.type.startsWith("audio/")) {
    toast(`“${file.name}” isn't an audio file 🎵`);
    return;
  }
  if (file.size > MAX_AUDIO_BYTES) {
    toast(`“${file.name}” is ${prettyBytes(file.size)} — audio needs to be under 15 MB 🎵`);
    return;
  }
  state.music = {
    type: "upload",
    file,
    title: $("#music-title").value.trim(),
    artist: $("#music-artist").value.trim(),
  };
  $("#music-file-name").textContent = `Attached: ${file.name}`;
}

/* ---- composer style choices ---- */

function renderComposerChoices() {
  renderStyleChips($("#entry-font-chips"), state.entryStyle.font, (font) => {
    state.entryStyle.font = font;
    renderComposerChoices();
  });
  renderColorDots($("#entry-text-colors"), TEXT_COLOR_CHOICES, state.entryStyle.textColor, (c) => {
    state.entryStyle.textColor = c;
    renderComposerChoices();
  });
  renderColorDots($("#entry-tint-colors"), TINT_CHOICES, state.entryStyle.tint, (c) => {
    state.entryStyle.tint = c;
    renderComposerChoices();
  });
  renderStickerPicker($("#entry-sticker-picker"), state.entryStyle.stickers, (emoji) => {
    state.entryStyle.stickers.push({
      emoji,
      x: 50 + (Math.random() * 40 - 20),
      y: 30 + (Math.random() * 30 - 15),
    });
  });
}

function renderStyleChips(wrap, selected, onPick) {
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const f of FONT_CHOICES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "style-chip" + (f.id === selected ? " active" : "");
    btn.dataset.font = f.id;
    btn.textContent = f.label;
    btn.addEventListener("click", () => onPick(f.id));
    wrap.appendChild(btn);
  }
}

function renderColorDots(wrap, choices, selected, onPick) {
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const c of choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "color-dot" + (c === selected ? " active" : "");
    btn.style.background = c || "transparent";
    if (!c) btn.title = "Default";
    btn.addEventListener("click", () => onPick(c));
    wrap.appendChild(btn);
  }
}

function renderStickerPicker(wrap, stickers, onAdd) {
  if (!wrap) return;
  wrap.innerHTML = "";
  const used = new Set((stickers || []).map((s) => s.emoji));
  for (const emoji of STICKER_CHOICES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sticker-choice" + (used.has(emoji) ? " active" : "");
    btn.textContent = emoji;
    btn.title = `Add ${emoji} sticker`;
    btn.addEventListener("click", () => onAdd(emoji));
    wrap.appendChild(btn);
  }
}

/* ---- save entry (create or edit) ---- */

async function handleSaveEntry(e) {
  e.preventDefault();
  const text = $("#entry-text").value.trim();
  const date = $("#entry-date").value || todayStr();
  const reminder = $("#entry-reminder").value || null;
  const author = $("#entry-author").value.trim() || state.name;
  const title = $("#music-title").value.trim();
  const artist = $("#music-artist").value.trim();

  const editing = !!state.editEntry;

  // Validate music settings before any upload starts.
  let music = null;
  if (state.musicSource === "upload") {
    if (state.music && state.music.file) {
      music = { type: "upload", title, artist };
    } else if (editing && state.editEntry.music && state.editEntry.music.type === "upload") {
      music = { type: "upload", title, artist, mediaId: state.editEntry.music.mediaId };
    }
    if (!music) {
      toast("Pick an audio file, or set the music source to “None”.");
      return;
    }
  } else if (state.musicSource === "url") {
    const url = $("#music-url").value.trim();
    if (url) {
      const problem = validateAudioUrl(url);
      if (problem) {
        toast(problem);
        return;
      }
      music = { type: "url", url, title, artist };
    }
  }

  const settings = buildEntrySettings();

  if (!editing && !text && state.media.length === 0) {
    toast("Write a little something or add a photo/video");
    return;
  }

  const saveBtn = $("#btn-save-entry");
  const originalLabel = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = "Uploading…";

  try {
    let saved;
    if (editing) {
      const fields = {
        author,
        text,
        date,
        reminder,
        settings: JSON.stringify(settings),
        music: music ? JSON.stringify(music) : JSON.stringify(null),
      };
      const audioFile = music && music.type === "upload" && state.music && state.music.file
        ? state.music.file
        : null;
      saved = await DB.patchEntryWithMedia(state.room, state.editEntry.id, fields, audioFile);
    } else {
      // Multipart upload: fields + up to 5 media files (+ optional audio,
      // which shares the 5-file budget).
      const form = new FormData();
      form.append("id", eId());
      form.append("author", author);
      form.append("text", text);
      form.append("date", date);
      if (reminder) form.append("reminder", reminder);
      form.append("settings", JSON.stringify(settings));
      if (music) form.append("music", JSON.stringify(music));
      for (const m of state.media) form.append("media", m.file, m.file.name);
      if (music && music.type === "upload" && state.music && state.music.file) {
        form.append("media", state.music.file, state.music.file.name || "song.mp3");
      }
      const res = await fetch(`/api/journals/${encodeURIComponent(state.room)}/entries`, {
        method: "POST",
        body: form,
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON error body */
      }
      if (!res.ok) throw new Error((data && data.error) || `Upload failed (${res.status})`);
      saved = data;
    }

    $("#entry-text").value = "";
    $("#entry-reminder").value = "";
    clearMedia();
    closeComposer();
    await refreshVisible();
    toast(editing ? "Entry updated" : "Entry posted");
  } catch (err) {
    console.error(err);
    toast(`${err.message || "Upload failed — please try again."}`);
    /* keep the form filled so nothing is lost */
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = originalLabel;
  }
}

/** Build the persisted settings JSON for the pending entry. */
function buildEntrySettings() {
  const s = {
    font: state.entryStyle.font || "",
    textColor: state.entryStyle.textColor || "",
    tint: state.entryStyle.tint || "",
    stickers: (state.entryStyle.stickers || []).slice(0, 12),
  };
  if (state.editEntry) {
    // Filters can't be re-picked while editing (media is immutable);
    // keep whatever the entry already stores.
    const old = state.editEntry.settings || {};
    s.mediaFilters = Array.isArray(old.mediaFilters) ? old.mediaFilters : [];
    s.photoFilter = old.photoFilter || "";
  } else {
    // Per-image filter (by upload order). The chips apply entry-wide;
    // writing it per index keeps the API shape exact.
    const filters = state.media.map((m) => m.filter || "");
    if (filters.some(Boolean)) {
      s.mediaFilters = filters;
    }
    const lead = filters[0] || "";
    if (lead) s.photoFilter = lead; // legacy single-photo path
  }
  return s;
}

/** Refetch whatever list the user is looking at and re-render. */
async function refreshVisible() {
  if (state.room && state.journal) {
    state.journal = await DB.getJournal(state.room);
    renderTimeline();
    return;
  }
  await renderHome();
}

async function handleDelete(entryId) {
  const entry = (state.journal ? state.journal.entries : []).find((x) => x.id === entryId);
  if (!entry) return;
  if (!confirm("Delete this memory? There's no undo 🥲")) return;
  try {
    await safeAwait(DB.deleteEntry(state.room, entryId));
  } catch {
    return;
  }
  await refreshVisible();
  toast("Memory removed");
}

/* ---- likes & comments ---- */

async function toggleLikeFor(entry, code) {
  try {
    const result = await DB.toggleLike(code || state.room, entry.id);
    entry.likeCount = result.likeCount;
    entry.likedByMe = result.liked;
    // Update every rendered copy of this entry (feed card + detail modal).
    document.querySelectorAll(
      `.bar-btn[data-action="like"][data-entry="${CSS.escape(entry.id)}"]`
    ).forEach((btn) => {
      btn.classList.toggle("liked", result.liked);
      btn.setAttribute("aria-pressed", String(result.liked));
    });
    document.querySelectorAll(
      `.post[data-entry="${CSS.escape(entry.id)}"] [data-like-count], .detail-card .post[data-entry="${CSS.escape(entry.id)}"] [data-like-count], #throwback-body .post[data-entry="${CSS.escape(entry.id)}"] [data-like-count]`
    ).forEach((el) => {
      el.textContent = result.likeCount > 0
        ? `${result.likeCount} like${result.likeCount === 1 ? "" : "s"}`
        : "0 likes";
    });
    // Keep any cached copies in sync so re-renders match.
    for (const list of [state.journal && state.journal.entries, state.feed && state.feed.entries]) {
      if (!list) continue;
      const cached = list.find((x) => x.id === entry.id);
      if (cached) {
        cached.likeCount = result.likeCount;
        cached.likedByMe = result.liked;
      }
    }
  } catch (err) {
    toast("⚠️ Couldn't save that like — try again.");
  }
}

/** Post a comment straight from the inline form on a card / modal. */
async function handleInlineComment(entry, code, cardEl, e) {
  const form = e.target;
  const input = form.querySelector(".inline-comment-input");
  const text = (input.value || "").trim();
  if (!text) {
    input.focus();
    return;
  }
  let author = state.name || state.profile.name || "";
  if (!author) {
    author = prompt("What's your name? (used for your comments)") || "";
    if (!author) return;
    state.name = author;
    state.profile.name = author;
    DB.saveProfile();
  }
  const postBtn = form.querySelector(".inline-comment-post");
  if (postBtn) postBtn.disabled = true;
  try {
    const created = await safeAwait(DB.addComment(code || state.room, entry.id, { author, text }));
    entry.comments = entry.comments || [];
    entry.comments.push(created);
    input.value = "";
    refreshInlineComments(entry);
    // Keep cached copies in sync.
    for (const list of [state.journal && state.journal.entries, state.feed && state.feed.entries]) {
      if (!list) continue;
      const cached = list.find((x) => x.id === entry.id);
      if (cached && cached !== entry) {
        cached.comments = cached.comments || [];
        cached.comments.push(created);
      }
    }
  } catch {
    /* toast already shown */
  } finally {
    if (postBtn) postBtn.disabled = false;
  }
}

/** Re-render the inline comment sections for every copy of an entry. */
function refreshInlineComments(entry) {
  const comments = entry.comments || [];
  document.querySelectorAll(
    `.post[data-entry="${CSS.escape(entry.id)}"] [data-comments], #detail-body .post[data-entry="${CSS.escape(entry.id)}"] [data-comments], #throwback-body [data-comments]`
  ).forEach((wrap) => {
    const card = wrap.closest(".post");
    const code = card ? (card.querySelector(".bar-btn[data-code]") ? card.querySelector(".bar-btn[data-code]").dataset.code : state.room) : state.room;
    const form = wrap.querySelector(".inline-comment-form");
    const tmp = document.createElement("div");
    tmp.innerHTML = inlineCommentsHtml(entry, code, {});
    const newWrap = tmp.querySelector("[data-comments]");
    // Preserve the current draft while swapping the comment list.
    const draft = form && form.querySelector(".inline-comment-input") ? form.querySelector(".inline-comment-input").value : "";
    wrap.innerHTML = newWrap.innerHTML;
    if (wrap.querySelector(".inline-comment-input")) wrap.querySelector(".inline-comment-input").value = draft;
    const newForm = wrap.querySelector(".inline-comment-form");
    if (newForm) {
      newForm.addEventListener("submit", (e) => {
        e.preventDefault();
        handleInlineComment(entry, code, card, e);
      });
    }
  });
}

async function openComments(entry, code) {
  // The comment bubble focuses the inline "Add a comment…" input that
  // already sits under every post (card, detail modal, throwback) so the
  // user types right on the post. The expanded thread modal stays
  // available for older wiring.
  const card = document.querySelector(
    `.post[data-entry="${CSS.escape(entry.id)}"]`
  );
  if (card) {
    const input = card.querySelector(".inline-comment-input");
    if (input) {
      input.focus();
      input.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
  }
  state.commentsFor = { code: code || state.room, entryId: entry.id, entry };
  $("#comment-author").value = state.name || "";
  $("#comment-text").value = "";
  await renderComments();
  $("#comments-modal").classList.remove("hidden");
}

function closeComments() {
  $("#comments-modal").classList.add("hidden");
  state.commentsFor = null;
}

async function renderComments() {
  if (!state.commentsFor) return;
  const { code, entryId, entry } = state.commentsFor;
  const list = $("#comments-list");
  list.innerHTML = "<li class='comment'><p class='comment-text' style='color:var(--ink-faint)'>Loading…</p></li>";
  try {
    const comments = await DB.listComments(code, entryId);
    entry.comments = comments;
    list.innerHTML = "";
    if (!comments.length) {
      list.innerHTML = "<li class='comment'><p class='comment-text' style='color:var(--ink-faint)'>No comments yet — start the conversation 💬</p></li>";
    }
    for (const c of comments) {
      const li = document.createElement("li");
      li.className = "comment";
      li.innerHTML = `
        <div class="comment-head">
          <span class="comment-author">${escapeHtml(c.author)}</span>
          <span class="comment-date">${prettyTimeAgo(c.createdAt) || prettyDate(c.createdAt && c.createdAt.slice(0, 10))}</span>
        </div>
        <p class="comment-text">${escapeHtml(c.text)}</p>`;
      list.appendChild(li);
    }
  } catch (err) {
    list.innerHTML = "";
    toast("⚠️ Couldn't load the comments.");
  }
}

async function handleAddComment(e) {
  e.preventDefault();
  if (!state.commentsFor) return;
  const author = $("#comment-author").value.trim();
  const text = $("#comment-text").value.trim();
  if (!author) {
    toast("Add your name first");
    return;
  }
  if (!text) {
    toast("Write a little something first");
    return;
  }
  const { code, entryId } = state.commentsFor;
  try {
    await safeAwait(DB.addComment(code, entryId, { author, text }));
    $("#comment-text").value = "";
    state.name = state.name || author;
    await renderComments();
  } catch {
    /* toast already shown by safeAwait */
  }
}

/* ---- throwback ---- */

/**
 * Throwback with real sound: renders the full post card (carousel with
 * unmuted videos + music player) and, when the entry has a song, starts
 * playback inside the click gesture so browsers allow it.
 */
async function openThrowback() {
  const entries = state.feed
    ? state.feed.entries
    : state.journal ? state.journal.entries : [];
  if (!entries.length) {
    toast("No memories yet — add one first");
    return;
  }
  const entry = entries[Math.floor(Math.random() * entries.length)];
  const throwCode = entry.diaryCode || state.room;
  renderThrowback(entry);
  $("#modal").classList.remove("hidden");
  requestAnimationFrame(() => syncCarouselHeight($("#throwback-body .carousel")));

  // Auto-start the song within the click gesture (autoplay-safe).
  const src = musicSource(entry);
  if (src) {
    const playBtn = document.querySelector("#throwback-body .music-play");
    const progressFill = document.querySelector("#throwback-body .music-progress-fill");
    const progressBar = document.querySelector("#throwback-body .music-progress-bar");
    const timeLabel = document.querySelector("#throwback-body .music-time");
    await AudioManager.play(throwCode + ":" + entry.id, src, {
      playBtn,
      progressFill,
      progressBar,
      timeLabel,
    });
  }
}

function closeThrowback() {
  AudioManager.stop();
  $("#modal").classList.add("hidden");
}

/* ---- automatic daily reminder popup (throwback-style) ---- */

const REMINDER_SEEN_PREFIX = "reminder_seen_";

/** Entry ids already shown as reminder popups today (per-date localStorage). */
function reminderSeenToday() {
  try {
    const arr = JSON.parse(localStorage.getItem(REMINDER_SEEN_PREFIX + todayStr()));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function markReminderSeen(entryId) {
  try {
    const key = REMINDER_SEEN_PREFIX + todayStr();
    const seen = reminderSeenToday();
    if (!seen.includes(entryId)) {
      seen.push(entryId);
      localStorage.setItem(key, JSON.stringify(seen));
    }
    // Drop stale keys from previous days so storage stays small.
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(REMINDER_SEEN_PREFIX) && k !== key) stale.push(k);
    }
    for (const k of stale) localStorage.removeItem(k);
  } catch {
    /* private mode: popups would just re-show; not fatal */
  }
}

/**
 * Check the entries currently in view for reminders due TODAY (exact
 * YYYY-MM-DD match) and pop up a throwback-style Reminder modal for the
 * first unseen one. Each shown reminder is marked seen immediately, so a
 * refresh or screen switch won't pop the same one again that day.
 * Safe to call after any Home/journal render.
 */
function maybeShowReminderPopup() {
  const entries = state.feed
    ? state.feed.entries
    : state.journal ? state.journal.entries : [];
  const today = todayStr();
  const seen = reminderSeenToday();
  const due = entries.filter((e) => e.reminder === today && !seen.includes(e.id));
  if (!due.length) return;

  const entry = due[0];
  const code = entry.diaryCode || state.room;
  markReminderSeen(entry.id);

  const body = $("#reminder-body");
  body.innerHTML = "";
  const card = buildPostCard(entry, {
    code,
    diary: entry.diaryCode ? entry : null,
    inModal: true,
  });
  card.style.border = "none";
  body.appendChild(card);

  // Modal was hidden while the card was built — re-measure once visible.
  requestAnimationFrame(() => syncCarouselHeight(card.querySelector(".carousel")));

  const nextBtn = $("#btn-next-reminder");
  // Queue of other due-today entries not yet shown this session.
  let queue = due.slice(1);
  const showNext = () => {
    const nxt = queue.find((e) => !reminderSeenToday().includes(e.id));
    if (!nxt) {
      closeReminderModal();
      return;
    }
    markReminderSeen(nxt.id);
    const ncard = buildPostCard(nxt, {
      code: nxt.diaryCode || state.room,
      diary: nxt.diaryCode ? nxt : null,
      inModal: true,
    });
    ncard.style.border = "none";
    body.innerHTML = "";
    body.appendChild(ncard);
    nextBtn.classList.toggle(
      "hidden",
      !queue.some((e) => e.id !== nxt.id && !reminderSeenToday().includes(e.id))
    );
  };
  nextBtn.classList.toggle("hidden", queue.length === 0);
  nextBtn.onclick = showNext;

  $("#reminder-modal").classList.remove("hidden");
}

function closeReminderModal() {
  $("#reminder-modal").classList.add("hidden");
  $("#reminder-body").innerHTML = "";
}

/* ---- customize diary ---- */

const customize = {
  settings: null,   // working copy of journal settings
  avatarUrl: null,  // local preview (or /api/assets/N) for the avatar
  coverUrl: null,
};

function openCustomize() {
  if (!state.journal) return;
  // Start from a full deep copy of the persisted settings so nothing
  // previously saved (avatar/cover ids, finishes, sticker transforms…)
  // is dropped when the working copy is PATCHed back on save.
  const s = state.journal.settings || {};
  customize.settings = {
    ...s,
    font: s.font || "",
    accent: s.accent || "",
    bg: s.bg || "",
    // Legacy "clean" id remapped to the expanded set's "matte".
    finish: FINISH_ALIASES[s.finish] || s.finish || "matte",
    bio: s.bio || "",
    headerAlign: s.headerAlign === "left" ? "left" : "center",
    avatarShape: AVATAR_SHAPE_CHOICES.some((a) => a.id === s.avatarShape) ? s.avatarShape : "circle",
    tileStyle: TILE_STYLE_CHOICES.some((t) => t.id === s.tileStyle) ? s.tileStyle : "vsco",
    stickers: Array.isArray(s.stickers) ? [...s.stickers] : [],
    profileStickers: Array.isArray(s.profileStickers)
      ? s.profileStickers.map((st) => ({ ...st }))
      : [],
  };
  customize.avatarUrl = s.avatarAssetId ? `/api/assets/${s.avatarAssetId}` : null;
  customize.coverUrl = s.coverAssetId ? `/api/assets/${s.coverAssetId}` : null;
  renderCustomizeEditor();
  $("#customize-modal").classList.remove("hidden");
}

function closeCustomize() {
  $("#customize-modal").classList.add("hidden");
  // Drop the working copy and restore the persisted look on the header.
  customize.settings = null;
  renderJournalStickers();
}

/** Map accent hex -> CSS variables used across the diary profile page. */
function accentVars(accent) {
  return {
    accent: accent || "",
    surface: accent ? hexToRgba(accent, 0.06) : "",
    tint: accent ? hexToRgba(accent, 0.14) : "",
    border: accent ? hexToRgba(accent, 0.35) : "",
  };
}

/** #RRGGBB + alpha (0-1) -> rgba() string. */
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "";
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function renderCustomizeEditor() {
  const s = customize.settings;
  const initials = initialsOf(state.journal.name);

  // Preview
  const cover = $("#customize-preview-cover");
  const vars = accentVars(s.accent);
  cover.style.background = customize.coverUrl
    ? `url("${customize.coverUrl}") center/cover`
    : s.bg || vars.tint || "var(--surface)";

  const avatar = $("#customize-preview-avatar");
  if (customize.avatarUrl) {
    avatar.innerHTML = `<img src="${customize.avatarUrl}" alt="Diary avatar preview">`;
  } else {
    avatar.textContent = initials;
  }

  renderProfileStickerPreview();

  // Background swatches
  const bgWrap = $("#bg-picker");
  bgWrap.innerHTML = "";
  for (const b of BG_CHOICES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bg-swatch" + (s.bg === b.value && !customize.coverUrl ? " active" : "");
    btn.style.background = b.value || vars.tint || "var(--surface)";
    btn.title = b.label;
    btn.addEventListener("click", () => {
      s.bg = b.value;
      renderCustomizeEditor();
    });
    bgWrap.appendChild(btn);
  }

  // Font chips
  renderStyleChips($("#diary-font-chips"), s.font, (font) => {
    s.font = font;
    renderCustomizeEditor();
  });

  // Accent dots
  renderColorDots($("#diary-accent-colors"), ACCENT_CHOICES, s.accent, (c) => {
    s.accent = c;
    renderCustomizeEditor();
  });

  // Finish / texture chips
  renderFinishChips($("#diary-finish-chips"), s.finish, (finish) => {
    s.finish = finish;
    renderCustomizeEditor();
  });

  // Diary bio / motto (live-edited text field)
  const bioInput = $("#diary-bio-input");
  if (bioInput) {
    bioInput.value = s.bio || "";
    bioInput.oninput = () => {
      s.bio = bioInput.value;
    };
  }

  // Header alignment chips
  renderChoiceChips($("#diary-align-chips"), HEADER_ALIGN_CHOICES, s.headerAlign, (align) => {
    s.headerAlign = align;
    renderCustomizeEditor();
  });

  // Avatar frame style chips
  renderChoiceChips($("#diary-avatar-shape-chips"), AVATAR_SHAPE_CHOICES, s.avatarShape, (shape) => {
    s.avatarShape = shape;
    renderCustomizeEditor();
  });

  // Gallery tile style chips
  renderChoiceChips($("#diary-tile-chips"), TILE_STYLE_CHOICES, s.tileStyle, (tile) => {
    s.tileStyle = tile;
    renderCustomizeEditor();
  });

  // Profile sticker picker (placed on the profile header itself)
  renderStickerPicker($("#diary-sticker-picker"), s.profileStickers, addProfileSticker);
  // Mirror the working copy onto the live profile header for direct editing.
  renderJournalStickers();
}

function renderFinishChips(wrap, selected, onPick) {
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const f of FINISH_CHOICES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "style-chip" + (f.id === selected ? " active" : "");
    btn.textContent = f.label;
    btn.addEventListener("click", () => onPick(f.id));
    wrap.appendChild(btn);
  }
}

/** Generic id/label chip picker (header alignment, avatar frame, tiles). */
function renderChoiceChips(wrap, choices, selected, onPick) {
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const c of choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "style-chip" + (c.id === selected ? " active" : "");
    btn.textContent = c.label;
    btn.addEventListener("click", () => onPick(c.id));
    wrap.appendChild(btn);
  }
}

function addProfileSticker(emoji) {
  const stickers = customize.settings.profileStickers;
  stickers.push({
    id: "st" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    emoji,
    x: 20 + Math.random() * 60,
    y: 20 + Math.random() * 40,
    scale: 1,
    rotate: 0,
  });
  renderProfileStickerPreview();
  renderJournalStickers();
}

/** Stickers live in the preview overlay and on the real profile header. */
function renderProfileStickerPreview() {
  const wrap = $("#customize-preview-stickers");
  if (!wrap) return;
  wrap.innerHTML = "";
  const stickers = customize.settings.profileStickers;
  for (const st of stickers) {
    const el = document.createElement("span");
    el.className = "preview-sticker";
    el.textContent = st.emoji;
    el.style.left = st.x + "%";
    el.style.top = st.y + "%";
    el.style.fontSize = 18 * (st.scale || 1) + "px";
    el.style.rotate = (st.rotate || 0) + "deg";
    const x = document.createElement("button");
    x.type = "button";
    x.className = "sticker-x";
    x.textContent = "✕";
    x.title = "Remove sticker";
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      const i = stickers.indexOf(st);
      if (i >= 0) stickers.splice(i, 1);
      renderProfileStickerPreview();
    });
    el.appendChild(x);
    wrap.appendChild(el);
    makeDraggable(el, wrap, (x, y) => {
      st.x = x;
      st.y = y;
      renderJournalStickers(); // keep the live profile header in sync
    });
  }
}

/** Drag-to-position helper (percent coords inside `container`). */
function makeDraggable(el, container, onDrop) {
  el.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".sticker-x, .sticker-tools")) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const rect = container.getBoundingClientRect();
      const x = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((ev.clientY - rect.top) / rect.height) * 100));
      el.style.left = x + "%";
      el.style.top = y + "%";
    };
    const up = (ev) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      const rect = container.getBoundingClientRect();
      const x = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((ev.clientY - rect.top) / rect.height) * 100));
      onDrop(Math.round(x * 10) / 10, Math.round(y * 10) / 10);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  });
}

async function handleDiaryAvatarPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file || !file.type.startsWith("image/")) return;
  try {
    const blob = await compressImage(file, 500, 0.85);
    const asset = await safeAwait(DB.uploadAsset(new File([blob], "avatar.jpg", { type: "image/jpeg" })));
    customize.settings.avatarAssetId = asset.id;
    customize.avatarUrl = asset.url;
    renderCustomizeEditor();
    toast("Profile picture updated");
  } catch (err) {
    toast("⚠️ " + (err.message || "Couldn't upload that picture."));
  }
}

async function handleDiaryCoverPick(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file || !file.type.startsWith("image/")) return;
  try {
    const blob = await compressImage(file, 1600, 0.85);
    const asset = await safeAwait(DB.uploadAsset(new File([blob], "cover.jpg", { type: "image/jpeg" })));
    customize.settings.coverAssetId = asset.id;
    customize.coverUrl = asset.url;
    renderCustomizeEditor();
    toast("Cover image updated");
  } catch (err) {
    toast("⚠️ " + (err.message || "Couldn't upload that cover."));
  }
}

function removeAvatar() {
  delete customize.settings.avatarAssetId;
  customize.avatarUrl = null;
  renderCustomizeEditor();
}

function removeCover() {
  delete customize.settings.coverAssetId;
  customize.coverUrl = null;
  renderCustomizeEditor();
}

async function handleSaveCustomize() {
  const btn = $("#btn-save-customize");
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    const saved = await safeAwait(DB.patchJournal(state.room, customize.settings));
    // Trust the server's returned journal object; refresh the full state
    // right after so a reload renders identical output.
    if (saved && saved.settings) {
      state.journal = { ...state.journal, settings: saved.settings };
    }
    state.journal = await DB.getJournal(state.room);
    state.feed = null; // diary avatars may have changed
    renderJournal();
    closeCustomize();
    toast("Diary look saved ✨");
  } catch {
    /* toast already shown */
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Changes";
  }
}

/* ============ 6. render ============ */

function showScreen(which) {
  $("#screen-home").classList.toggle("hidden", which !== "home");
  $("#screen-journal").classList.toggle("hidden", which !== "journal");
}

/** Render the Home screen: stories bar + unified feed (or onboarding). */
async function renderHome() {
  const hasRooms = state.profile.rooms.length > 0;
  $("#onboarding").classList.toggle("hidden", hasRooms);
  if (!hasRooms) {
    if (state.profile.name) $("#create-your-name").value = state.profile.name;
    $("#stories-bar").innerHTML = "";
    $("#home-feed").innerHTML = "";
    $("#home-empty").classList.add("hidden");
    return;
  }

  let feed = { diaries: [], entries: [] };
  try {
    feed = await DB.getFeed(state.profile.rooms);
  } catch {
    /* offline: show the last cached feed rather than a broken one */
  }
  // Prune rooms the server no longer knows about.
  const liveCodes = new Set(feed.diaries.map((d) => d.code));
  if (state.profile.rooms.some((c) => !liveCodes.has(c))) {
    state.profile.rooms = state.profile.rooms.filter((c) => liveCodes.has(c));
    if (!liveCodes.has(state.profile.current)) state.profile.current = null;
    DB.saveProfile();
  }
  state.feed = feed;

  renderStoriesBar(feed.diaries);

  const wrap = $("#home-feed");
  wrap.innerHTML = "";
  $("#home-empty").classList.toggle("hidden", feed.entries.length > 0);
  for (const entry of feed.entries) {
    wrap.appendChild(buildPostCard(entry, { code: entry.diaryCode, diary: entry }));
  }
  // Automatic once-a-day reminder popup across all my journals.
  maybeShowReminderPopup();
}

/** Instagram-style stories bar: circular gradient-ring avatars. */
function renderStoriesBar(diaries) {
  const bar = $("#stories-bar");
  bar.innerHTML = "";
  for (const d of diaries) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "story";
    btn.setAttribute("aria-label", `Open diary ${d.name}`);
    const s = d.settings || {};
    const avatarInner = s.avatarAssetId
      ? `<img class="story-avatar" src="/api/assets/${s.avatarAssetId}" alt="">`
      : `<span class="story-initials">${initialsOf(d.name)}</span>`;
    btn.innerHTML = `
      <span class="story-ring">
        <span class="story-ring-inner">${avatarInner}</span>
      </span>
      <span class="story-name">${escapeHtml(d.name)}</span>`;
    btn.addEventListener("click", () => enterRoom(d.code, state.profile.name || ""));
    bar.appendChild(btn);
  }
}

/** Render the journal header with its customized look. */
function renderJournal() {
  const j = state.journal;
  const s = j.settings || {};

  $("#journal-name").textContent = j.name;
  if (s.font) $("#journal-name").dataset.font = s.font;
  else delete $("#journal-name").dataset.font;
  $("#journal-code").textContent = j.code;
  $("#journal-type").textContent = j.type === "private" ? "Private" : "Shared";

  // Avatar: uploaded picture, else initials emblem.
  const emblem = $("#journal-emblem");
  if (s.avatarAssetId) {
    emblem.innerHTML = `<img src="/api/assets/${s.avatarAssetId}" alt="">`;
  } else {
    emblem.textContent = initialsOf(j.name);
  }

  // Cover / background banner.
  // Cover photo: full-bleed banner only when the diary has one — with no
  // cover the banner collapses and the header sits on open canvas.
  const banner = $("#journal-banner");
  const coverEl = $("#journal-cover");
  const hasCover = !!s.coverAssetId;
  banner.style.display = hasCover || !!s.bg ? "block" : "none";
  coverEl.style.background = hasCover
    ? `url("/api/assets/${s.coverAssetId}") center/cover`
    : s.bg || "transparent";
  coverEl.style.opacity = hasCover || s.bg ? "1" : "0";

  // Accent color theme: CSS variables drive the whole profile page
  // (canvas tint, borders, buttons, active tabs).
  const wrap = $("#journal-wrap");
  const vars = accentVars(s.accent);
  wrap.style.setProperty("--profile-accent", s.accent || "#0D0D0D");
  wrap.style.setProperty("--profile-surface", vars.surface || "transparent");
  wrap.style.setProperty("--profile-tint", vars.tint || "transparent");
  wrap.style.setProperty("--profile-border", vars.border || "var(--hairline)");
  // Canvas color behind the pattern layer: accent surface tint when one is
  // chosen, plain canvas otherwise.
  wrap.style.setProperty("--profile-canvas", s.accent ? vars.surface : "var(--canvas)");

  // Surface finish / texture (grain, gloss, paper, gradient, patterns…).
  // Legacy "clean" id remaps to "matte".
  const finish = FINISH_ALIASES[s.finish] || s.finish || "matte";
  wrap.dataset.finish = FINISH_CHOICES.some((f) => f.id === finish) ? finish : "matte";
  // Mirror the finish onto the screen element: all background textures
  // render on #screen-journal::before/::after behind the content.
  $("#screen-journal").dataset.finish = wrap.dataset.finish;

  // Expanded profile design options: header layout, avatar frame and
  // gallery tile style are set on the whole screen so the gallery and
  // header pick them up together.
  const screen = $("#screen-journal");
  screen.dataset.headerAlign = s.headerAlign === "left" ? "left" : "center";
  screen.dataset.avatarShape = AVATAR_SHAPE_CHOICES.some((a) => a.id === s.avatarShape)
    ? s.avatarShape
    : "circle";
  screen.dataset.tileStyle = TILE_STYLE_CHOICES.some((t) => t.id === s.tileStyle)
    ? s.tileStyle
    : "vsco";

  // Diary bio / motto under the title.
  const bioEl = $("#journal-bio");
  if (bioEl) bioEl.textContent = s.bio || "";

  // Profile stickers.
  renderJournalStickers();

  const count = j.entries.length;
  const memberCount = j.members.length;
  $("#journal-meta").textContent =
    `${j.type === "private" ? "PRIVATE JOURNAL" : "SHARED JOURNAL"} · CODE: ${j.code}`;
  $("#members-line").textContent =
    `${count === 1 ? "1 entry" : `${count} entries`} · ` +
    `${memberCount === 1 ? "1 member" : `${memberCount} members`}`;
  $("#entry-date").value = todayStr();
  renderTimeline();
}

/**
 * Render the profile stickers onto the journal header. Locked (pointer-
 * events: none) for visitors; while the Customize editor is open they
 * become draggable/resizable/removable directly on the header.
 */
function renderJournalStickers() {
  const layer = $("#journal-stickers");
  const header = $("#journal-header");
  if (!layer || !header) return;
  layer.innerHTML = "";
  const s = (state.journal && state.journal.settings) || {};
  const editing = !!(customize.settings && customize.settings.profileStickers);
  const stickers = editing
    ? customize.settings.profileStickers
    : Array.isArray(s.profileStickers) ? s.profileStickers : [];

  layer.classList.toggle("editing", editing);
  for (const st of stickers) {
    const el = document.createElement("span");
    el.className = "journal-sticker";
    el.textContent = st.emoji;
    el.style.left = (st.x || 50) + "%";
    el.style.top = (st.y || 50) + "%";
    el.style.fontSize = 28 * (st.scale || 1) + "px";
    if (st.rotate) el.style.rotate = st.rotate + "deg";

    if (editing) {
      const tools = document.createElement("span");
      tools.className = "sticker-tools";
      for (const [label, title, fn] of [
        ["−", "Smaller", () => { st.scale = Math.max(0.4, (st.scale || 1) - 0.15); }],
        ["+", "Bigger", () => { st.scale = Math.min(3, (st.scale || 1) + 0.15); }],
        ["↻", "Rotate", () => { st.rotate = ((st.rotate || 0) + 15) % 360; }],
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.title = title;
        b.setAttribute("aria-label", `${title} sticker`);
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          fn();
          renderJournalStickers();
        });
        tools.appendChild(b);
      }
      const x = document.createElement("button");
      x.type = "button";
      x.textContent = "✕";
      x.title = "Remove sticker";
      x.setAttribute("aria-label", "Remove sticker");
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        const i = stickers.indexOf(st);
        if (i >= 0) stickers.splice(i, 1);
        renderJournalStickers();
      });
      tools.appendChild(x);
      el.appendChild(tools);
      makeDraggable(el, header, (x2, y2) => {
        st.x = x2;
        st.y = y2;
      });
    }
    layer.appendChild(el);
  }
}

function isDue(entry) {
  return !!entry.reminder && entry.reminder <= todayStr();
}

/** Build one feed post card element for an entry. */
function buildPostCard(entry, { code, diary, inModal = false } = {}) {
  const el = document.createElement("article");
  el.className = "post";
  el.dataset.entry = entry.id;

  const s = entry.settings || {};
  const diarySettings = diary ? (diary.diarySettings || diary.settings || {}) : (state.journal ? (state.journal.settings || {}) : {});
  const diaryName = diary
    ? (diary.diaryName || (state.journal && state.journal.name) || "Diary")
    : (state.journal ? state.journal.name : "Diary");
  const avatarUrl = diarySettings.avatarAssetId ? `/api/assets/${diarySettings.avatarAssetId}` : null;
  const initials = initialsOf(diaryName);
  const effectiveCode = code || state.room;

  // Optional card tint.
  if (s.tint) {
    el.style.background = s.tint;
    if (s.tint === "#101012") el.classList.add("tinted-dark");
  }

  // Stickers layer.
  const stickers = Array.isArray(s.stickers) ? s.stickers : [];

  // Media carousel.
  const items = visualMedia(entry);

  const topHtml = `
    <div class="post-top">
      ${avatarUrl
        ? `<img class="post-avatar" src="${avatarUrl}" alt="${escapeHtml(diaryName)}">`
        : `<span class="post-avatar-initials">${initials}</span>`}
      <div class="post-id" data-action="open-diary" data-code="${effectiveCode}">
        <p class="post-diary-name">${escapeHtml(diaryName)}</p>
        <p class="post-meta">${escapeHtml(entry.author)} · ${escapeHtml(postTimestamp(entry))}</p>
      </div>
    </div>`;

  const mediaHtml = items.length
    ? `<div class="post-media-wrap">${carouselHtml(entry, items)}</div>`
    : "";

  const captionFont = s.font || "";
  const captionColor = s.textColor || "";
  const likeCount = entry.likeCount || 0;
  const comments = entry.comments || [];

  // Horizontal Instagram-style action bar sits directly below the image
  // and above the caption. Music player follows when a song is attached.
  el.innerHTML = `
    ${topHtml}
    ${mediaHtml}
    ${actionBarHtml(entry, effectiveCode)}
    <div class="post-main">
      <p class="post-like-count${inModal ? " modal-like-count" : ""}" data-like-count>${likeCount ? `${likeCount} like${likeCount === 1 ? "" : "s"}` : ""}</p>
      <p class="post-caption" ${captionFont ? `data-font="${captionFont}"` : ""} ${captionColor ? `style="color:${captionColor}"` : ""}><span class="caption-author">${escapeHtml(entry.author)}</span>${entry.text ? " " + escapeHtml(entry.text) : ""}</p>
      ${entry.music ? musicBarHtml(entry) : ""}
      ${entry.reminder ? `<span class="reminder-chip${isDue(entry) ? " due" : ""}">REVISIT ${prettyDate(entry.reminder)}</span>` : ""}
      ${inlineCommentsHtml(entry, effectiveCode, { inModal })}
      ${stickers.length ? stickerLayerHtml(stickers) : ""}
    </div>`;

  wirePostCard(el, entry, effectiveCode);
  return el;
}

/** Horizontal Instagram-style action bar (below image, above caption). */
function actionBarHtml(entry, code) {
  const liked = entry.likedByMe;
  const hasMusic = !!musicSource(entry);
  const attrs = `data-entry="${entry.id}" data-code="${code}"`;
  return `
    <div class="post-action-bar">
      <div class="action-bar-left">
        <button type="button" class="bar-btn${liked ? " liked" : ""}" data-action="like" ${attrs} aria-label="Like" aria-pressed="${liked}" title="Like">
          ${ICONS.heart}
        </button>
        <button type="button" class="bar-btn" data-action="comment" ${attrs} aria-label="Comment" title="Comment">
          ${ICONS.comment}
        </button>
        ${hasMusic ? `
        <button type="button" class="bar-btn music-btn" data-action="music" ${attrs} data-music-key="${CSS.escape(code + ":" + entry.id)}" aria-label="Play or pause song" title="Play song">
          ${ICONS.music}
        </button>` : ""}
        <button type="button" class="bar-btn" data-action="share" ${attrs} aria-label="Share" title="Share">
          ${ICONS.share}
        </button>
      </div>
      <div class="action-bar-right">
        <button type="button" class="bar-btn" data-action="filter" ${attrs} aria-label="Change photo filter" title="Filter">
          ${ICONS.filter}
        </button>
        <button type="button" class="bar-btn" data-action="customize" ${attrs} aria-label="Customize entry" title="Customize">
          ${ICONS.wand}
        </button>
        <button type="button" class="bar-btn" data-action="edit" ${attrs} aria-label="Edit entry" title="Edit">
          ${ICONS.edit}
        </button>
        <button type="button" class="bar-btn danger" data-action="delete" ${attrs} aria-label="Delete entry" title="Delete">
          ${ICONS.trash}
        </button>
      </div>
    </div>`;
}

/** Inline comments section rendered on the card and modal. */
function inlineCommentsHtml(entry, code, { inModal = false } = {}) {
  const comments = entry.comments || [];
  const listHtml = comments.length
    ? comments
        .slice(-4) // last few keep the card compact; the modal shows all
        .map(
          (c) =>
            `<p class="inline-comment"><span class="inline-comment-author">${escapeHtml(c.author)}</span> ${escapeHtml(c.text)}</p>`
        )
        .join(comments.length > 4 ? `<p class="inline-comments-more">View all ${comments.length} comments</p>` : "")
    : "";
  const author = escapeHtml(state.name || "");
  return `
    <div class="post-comments" data-comments>
      ${listHtml}
      <form class="inline-comment-form" data-action="add-comment">
        <input type="text" class="inline-comment-input" placeholder="Add a comment…" maxlength="1000" aria-label="Add a comment" value="${author ? "" : ""}">
        <button type="submit" class="inline-comment-post">Post</button>
      </form>
    </div>`;
}

function stickerLayerHtml(stickers) {
  return `<div class="post-stickers">${stickers
    .map(
      (st) =>
        `<span class="post-sticker" style="left:${st.x || 50}%;top:${st.y || 50}%">${st.emoji}</span>`
    )
    .join("")}</div>`;
}

/** Carousel markup: track + arrows + dots + counter + right-tap zone. */
function carouselHtml(entry, items) {
  const slides = items
    .map((m, i) => {
      const filter = slideFilter(entry, i);
      const filterAttr = filter ? ` data-filter="${filter}"` : "";
      if (m.mimeType && m.mimeType.startsWith("video/")) {
        // Unmuted with controls so entry video sound is audible (bug fix).
        return `<div class="carousel-slide"><video controls playsinline preload="metadata" src="${m.url}"${filterAttr}></video></div>`;
      }
      return `<div class="carousel-slide"><img src="${m.url}" alt="Memory photo by ${escapeHtml(entry.author)}" loading="lazy" data-lightbox${filterAttr}></div>`;
    })
    .join("");

  const multi = items.length > 1;
  return `
    <div class="carousel" data-count="${items.length}" data-index="0">
      <div class="carousel-track">${slides}</div>
      ${multi ? `<button class="carousel-btn prev" type="button" aria-label="Previous photo">&lt;</button>` : ""}
      ${multi ? `<button class="carousel-btn next" type="button" aria-label="Next photo">&gt;</button>` : ""}
      ${multi ? `<span class="carousel-next-zone" aria-hidden="true"></span>` : ""}
      ${multi ? `<span class="carousel-counter">1/${items.length}</span>` : ""}
      ${multi ? `<div class="carousel-dots">${items
        .map((_, i) => `<button class="carousel-dot${i === 0 ? " active" : ""}" type="button" data-dot="${i}" aria-label="Go to photo ${i + 1}"></button>`)
        .join("")}</div>` : ""}
    </div>`;
}

/**
 * Dynamic carousel height: the track is a horizontal flex row, so slides
 * would stretch to the tallest sibling. The track uses align-items:flex-start
 * and the viewport height is set to the ACTIVE slide's rendered height, so
 * shorter/landscape photos never show blank bars above or below.
 */
function syncCarouselHeight(carousel) {
  if (!carousel) return;
  const viewport = carousel.classList.contains("carousel") ? carousel : carousel.querySelector(".carousel");
  const track = viewport && viewport.querySelector(".carousel-track");
  if (!viewport || !track) return;
  const count = Number(viewport.dataset.count) || 1;
  const idx = ((Number(viewport.dataset.index) % count) + count) % count;
  const slide = track.children[idx];
  if (!slide) return;
  const h = slide.offsetHeight;
  if (h > 0) viewport.style.height = h + "px";
}

/** Attach load/resize listeners so a carousel's height tracks its media. */
function wireCarouselHeight(carousel) {
  if (!carousel) return;
  const track = carousel.querySelector(".carousel-track");
  if (!track) return;
  const sync = () => syncCarouselHeight(carousel);
  track.querySelectorAll("img, video").forEach((el) => {
    el.addEventListener("load", sync);
    el.addEventListener("loadedmetadata", sync);
    if (el.complete && el.naturalHeight > 0) sync();
  });
  syncCarouselHeight(carousel);
}

/** Advance a carousel to `index` (wrapping) and update its UI. */
function carouselGo(carousel, index) {
  const count = Number(carousel.dataset.count);
  const clamped = ((index % count) + count) % count;
  carousel.dataset.index = clamped;
  const track = carousel.querySelector(".carousel-track");
  if (track) track.style.transform = `translateX(-${clamped * 100}%)`;
  const counter = carousel.querySelector(".carousel-counter");
  if (counter) counter.textContent = `${clamped + 1}/${count}`;
  carousel.querySelectorAll(".carousel-dot").forEach((d) => {
    d.classList.toggle("active", Number(d.dataset.dot) === clamped);
  });
  // Track height follows the newly active slide (smooth via CSS transition).
  syncCarouselHeight(carousel);
}

/**
 * The old vertical right-side action sidebar was removed — all actions
 * now live in the horizontal Instagram-style bar (actionBarHtml) placed
 * below the image and above the caption.
 */

/** Music mini player markup. */
function musicBarHtml(entry) {
  const src = musicSource(entry);
  const m = entry.music;
  const title = m.title || "Untitled song";
  const artist = m.artist || (m.type === "upload" ? "Attached audio" : "Linked song");
  return `
    <div class="music-bar" data-entry="${entry.id}">
      <button class="music-play" type="button" aria-label="Play or pause song">${ICONS.play}</button>
      <div class="music-info">
        <p class="music-title">${escapeHtml(title)}</p>
        <p class="music-artist">${escapeHtml(artist)}</p>
        <div class="music-progress">
          <span class="music-progress-bar"><span class="music-progress-fill"></span></span>
          <span class="music-time">0:00 / 0:00</span>
        </div>
      </div>
    </div>`;
}

/** Attach all behavior to a built post card. */
function wirePostCard(el, entry, code) {
  const key = (code || state.room) + ":" + entry.id;

  // Carousel navigation.
  const carousel = el.querySelector(".carousel");
  if (carousel) {
    wireCarouselHeight(carousel);
    const prev = carousel.querySelector(".carousel-btn.prev");
    const next = carousel.querySelector(".carousel-btn.next");
    if (prev) prev.addEventListener("click", () => carouselGo(carousel, Number(carousel.dataset.index) - 1));
    if (next) next.addEventListener("click", () => carouselGo(carousel, Number(carousel.dataset.index) + 1));
    const zone = carousel.querySelector(".carousel-next-zone");
    if (zone) zone.addEventListener("click", () => carouselGo(carousel, Number(carousel.dataset.index) + 1));
    carousel.querySelectorAll(".carousel-dot").forEach((dot) => {
      dot.addEventListener("click", () => carouselGo(carousel, Number(dot.dataset.dot)));
    });
    // Tap the right side of the image itself (outside the zone, e.g. video).
    carousel.addEventListener("click", (e) => {
      if (e.target.closest(".carousel-btn, .carousel-dot, video, .carousel-next-zone")) return;
      const rect = carousel.getBoundingClientRect();
      if (e.clientX - rect.left > rect.width * 0.55) {
        carouselGo(carousel, Number(carousel.dataset.index) + 1);
      }
    });
    // Open lightbox on image clicks (left side; right side advances).
    carousel.querySelectorAll("img[data-lightbox]").forEach((img) => {
      img.addEventListener("click", () => openLightbox(entry, code));
    });
  }

  // Music player.
  const playBtn = el.querySelector(".music-play");
  if (playBtn) {
    const src = musicSource(entry);
    playBtn.addEventListener("click", async () => {
      await AudioManager.toggle(key, src, {
        playBtn,
        progressFill: el.querySelector(".music-progress-fill"),
        progressBar: el.querySelector(".music-progress-bar"),
        timeLabel: el.querySelector(".music-time"),
      });
    });
    // Keyboard access.
    playBtn.addEventListener("keydown", async (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        await AudioManager.toggle(key, src, {
          playBtn,
          progressFill: el.querySelector(".music-progress-fill"),
          progressBar: el.querySelector(".music-progress-bar"),
          timeLabel: el.querySelector(".music-time"),
        });
      }
    });
  }

  // Horizontal Instagram-style action bar.
  el.querySelectorAll(".bar-btn").forEach((btn) => {
    const action = btn.dataset.action;
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      switch (action) {
        case "like":
          await toggleLikeFor(entry, code);
          break;
        case "comment":
          await openComments(entry, code);
          break;
        case "music": {
          const src = musicSource(entry);
          if (!src) {
            toast("No song attached to this entry");
            return;
          }
          const bar = el.querySelector(".music-bar");
          await AudioManager.toggle(key, src, {
            playBtn: bar && bar.querySelector(".music-play"),
            progressFill: bar && bar.querySelector(".music-progress-fill"),
            progressBar: bar && bar.querySelector(".music-progress-bar"),
            timeLabel: bar && bar.querySelector(".music-time"),
          });
          break;
        }
        case "filter":
          openFilterMenu(entry, el, code);
          break;
        case "customize":
          openEntryStyleEditor(entry, code);
          break;
        case "share": {
          const url = `${location.origin}${location.pathname}?room=${code || state.room}`;
          await copyText(url, "Link copied");
          break;
        }
        case "edit":
          openComposer(entry);
          break;
        case "delete":
          await handleDeleteFrom(entry, code);
          break;
      }
    });
  });

  // Inline comment form on the card itself.
  const commentForm = el.querySelector(".inline-comment-form");
  if (commentForm) {
    commentForm.addEventListener("submit", (e) => {
      e.preventDefault();
      handleInlineComment(entry, code, el, e);
    });
  }

  // Diary name opens the diary.
  const diaryBtn = el.querySelector(".post-id[data-action='open-diary']");
  if (diaryBtn) {
    diaryBtn.addEventListener("click", () => enterRoom(diaryBtn.dataset.code, state.profile.name || ""));
  }
}

/** Entry deletion that works from any screen (home feed or journal). */
async function handleDeleteFrom(entry, code) {
  if (!confirm("Delete this memory? There's no undo 🥲")) return;
  try {
    await safeAwait(DB.deleteEntry(code || state.room, entry.id));
  } catch {
    return;
  }
  if (state.room === (code || state.room) && state.journal) {
    await refreshVisible();
  } else {
    state.feed = null;
    await renderHome();
  }
  toast("Memory removed");
}

/* ---- filter & style quick-editors (from the action panel) ---- */

function openFilterMenu(entry, cardEl, code) {
  let menu = cardEl.querySelector(".filter-popover");
  if (menu) {
    menu.remove();
    return;
  }
  document.querySelectorAll(".filter-popover").forEach((m) => m.remove());
  menu = document.createElement("div");
  menu.className = "filter-popover";
  const current = slideFilter(entry, 0);
  for (const f of FILTERS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "filter-chip" + (f.id === current ? " active" : "");
    btn.textContent = f.label;
    btn.addEventListener("click", async () => {
      const s = { ...(entry.settings || {}) };
      // Apply entry-wide (also fills per-media for consistency).
      s.photoFilter = f.id;
      s.mediaFilters = visualMedia(entry).map(() => f.id);
      try {
        await safeAwait(DB.patchEntry(code || state.room, entry.id, {
          settings: JSON.stringify(s),
        }));
        Object.assign(entry.settings, s);
        cardEl.querySelectorAll(".carousel-slide img, .carousel-slide video").forEach((m) => {
          if (f.id) m.dataset.filter = f.id;
          else delete m.dataset.filter;
        });
        menu.remove();
        toast(f.id ? `${f.label} filter applied` : "Back to original");
      } catch {
        /* toast already shown */
      }
    });
    menu.appendChild(btn);
  }
  cardEl.appendChild(menu);
}

function openEntryStyleEditor(entry, code) {
  // Reuse the composer's style chips in a small prompt-based flow:
  // the composer is the full editor; here we open it directly.
  if (state.room === (code || state.room)) {
    openComposer(entry);
  } else {
    // Entry from another diary on the Home feed: enter that diary first,
    // then open the editor.
    enterRoom(code, state.profile.name || "").then(() => openComposer(entry));
  }
}

/* ---- timeline (journal screen) ---- */

/** Apply the active filter tab and re-render the timeline. */
function setFilter(filter) {
  state.filter = filter;
  document.querySelectorAll("#filter-tabs button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === filter);
  });
  renderTimeline();
}

function entriesPassFilter(entry) {
  if (state.filter === "media") return visualMedia(entry).length > 0;
  return true; // "all"
}

function renderTimeline() {
  const j = state.journal;
  if (!j) return;
  const entries = [...j.entries]
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .filter(entriesPassFilter);

  const list = $("#timeline");
  list.innerHTML = "";
  $("#empty-state").classList.toggle("hidden", entries.length > 0);

  // VSCO-style multi-column masonry gallery: clean tiles, edge-to-edge
  // media at natural aspect ratio, no card chrome or side action bars.
  // Tapping a tile opens the full post in the detail modal.
  for (const entry of entries) {
    list.appendChild(buildGalleryTile(entry, j.code));
  }

  // Fewer entries than columns looks off-balance (2 photos crammed into the
  // left half of a 4-column grid), so cap the column count at the entry
  // count and narrow the gallery when there are only 1-2 tiles.
  const cols = Math.max(1, Math.min(entries.length, window.innerWidth >= 768 ? 4 : 2));
  list.dataset.cols = String(cols);
  list.style.setProperty("--gallery-cols", String(cols));
}

/** One VSCO gallery tile for the journal timeline. */
function buildGalleryTile(entry, code) {
  const li = document.createElement("li");
  const s = entry.settings || {};
  const items = visualMedia(entry);
  const isMedia = items.length > 0;

  li.className = "entry " + (isMedia ? "entry-media" : "entry-text") + (isDue(entry) ? " entry-due" : "");
  li.dataset.entry = entry.id;

  if (s.tint) li.style.background = s.tint;

  if (isMedia) {
    const first = items[0];
    const filter = slideFilter(entry, 0);
    const filterAttr = filter ? ` data-filter="${filter}"` : "";
    const stickerHtml = (Array.isArray(s.stickers) && s.stickers.length)
      ? stickerLayerHtml(s.stickers)
      : "";
    if (first.mimeType && first.mimeType.startsWith("video/")) {
      li.innerHTML = `
        <div class="tile-media">
          <video src="${first.url}" preload="metadata" muted playsinline${filterAttr}></video>
          ${items.length > 1 ? `<span class="media-count">1/${items.length}</span>` : ""}
          <span class="media-play">${ICONS.play}</span>
          ${stickerHtml}
          ${tileOverlayHtml(entry)}
        </div>`;
    } else {
      li.innerHTML = `
        <div class="tile-media">
          <img src="${first.url}" alt="Memory by ${escapeHtml(entry.author)}" loading="lazy"${filterAttr}>
          ${items.length > 1 ? `<span class="media-count">1/${items.length}</span>` : ""}
          ${stickerHtml}
          ${tileOverlayHtml(entry)}
        </div>`;
    }
  } else {
    const captionFont = s.font || "";
    li.innerHTML = `
      <p class="tile-quote"${captionFont ? ` data-font="${captionFont}"` : ""}>${escapeHtml(entry.text)}</p>
      <div class="tile-meta">
        <span>${escapeHtml(entry.author)}</span>
        <span>·</span>
        <span>${prettyDate(entry.date)}</span>
        ${entry.music ? `<span>· ♪</span>` : ""}
        ${entry.reminder ? `<span class="reminder-chip${isDue(entry) ? " due" : ""}">REVISIT ${prettyDate(entry.reminder)}</span>` : ""}
      </div>`;
  }

  li.addEventListener("click", () => openPostDetail(entry, code));
  return li;
}

/** Hover overlay with author + caption for gallery tiles. */
function tileOverlayHtml(entry) {
  const text = entry.text || "";
  return `
    <div class="tile-overlay">
      <span class="ov-author">${escapeHtml(entry.author)}</span>
      <span class="ov-date">${prettyDate(entry.date)}</span>
      ${text ? `<p class="ov-text">${escapeHtml(text)}</p>` : ""}
    </div>`;
}

/* ---- post detail modal (full post: carousel, action bar, music, comments) ---- */

let detailEntry = null;
let detailCode = "";

function openPostDetail(entry, code) {
  detailEntry = entry;
  detailCode = code || state.room;
  renderPostDetail(entry, detailCode);
  $("#detail-modal").classList.remove("hidden");
  requestAnimationFrame(() => syncCarouselHeight($("#detail-body .carousel")));
}

function renderPostDetail(entry, code) {
  const body = $("#detail-body");
  body.innerHTML = "";
  const card = buildPostCard(entry, { code, diary: null, inModal: true });
  card.classList.add("post-detail");
  body.appendChild(card);
  // The music bar's play button and progress UI are wired by
  // wirePostCard (inside buildPostCard) — nothing extra to hook up.
}

function closeDetail() {
  AudioManager.stop();
  $("#detail-modal").classList.add("hidden");
  $("#detail-body").innerHTML = "";
  detailEntry = null;
  detailCode = "";
}

/** Throwback renders the full post card with sound. */
function renderThrowback(entry) {
  const body = $("#throwback-body");
  body.innerHTML = "";
  const card = buildPostCard(entry, {
    code: entry.diaryCode || state.room,
    diary: entry.diaryCode ? entry : null,
  });
  card.style.border = "none";
  body.appendChild(card);
}

/* ---- lightbox (carousel + sidebar) ---- */

let lightboxEntry = null;
let lightboxCode = "";

function openLightbox(entry, code) {
  lightboxEntry = entry;
  lightboxCode = code || state.room;
  const items = visualMedia(entry);

  const stage = $("#lightbox-stage");
  stage.innerHTML = carouselHtml(entry, items);
  const carousel = stage.querySelector(".carousel");
  wireCarouselHeight(carousel);
  const prev = carousel.querySelector(".carousel-btn.prev");
  const next = carousel.querySelector(".carousel-btn.next");
  if (prev) prev.addEventListener("click", () => carouselGo(carousel, Number(carousel.dataset.index) - 1));
  if (next) next.addEventListener("click", () => carouselGo(carousel, Number(carousel.dataset.index) + 1));
  carousel.querySelectorAll(".carousel-dot").forEach((dot) => {
    dot.addEventListener("click", () => carouselGo(carousel, Number(dot.dataset.dot)));
  });
  carousel.addEventListener("click", (e) => {
    if (e.target.closest(".carousel-btn, .carousel-dot, video")) return;
    const rect = carousel.getBoundingClientRect();
    if (e.clientX - rect.left > rect.width * 0.55) {
      carouselGo(carousel, Number(carousel.dataset.index) + 1);
    }
  });

  $("#lightbox-sidebar").innerHTML = `
    <div class="lightbox-actions">
      ${actionBarHtml(entry, lightboxCode)}
    </div>`;
  $("#lightbox-sidebar").querySelectorAll(".bar-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      if (action === "like") await toggleLikeFor(entry, lightboxCode);
      else if (action === "comment") await openComments(entry, lightboxCode);
      else if (action === "share") {
        await copyText(`${location.origin}${location.pathname}?room=${lightboxCode}`, "Link copied");
      } else if (action === "edit") {
        closeLightbox();
        openEntryStyleEditor(entry, lightboxCode);
      } else if (action === "delete") {
        closeLightbox();
        await handleDeleteFrom(entry, lightboxCode);
      } else if (action === "music") {
        const src = musicSource(entry);
        if (!src) {
          toast("No song attached to this entry");
          return;
        }
        await AudioManager.toggle(lightboxCode + ":" + entry.id, src, {
          playBtn: null,
          progressFill: null,
          progressBar: null,
          timeLabel: null,
        });
      } else if (action === "filter") {
        toast("Use the FILTER button on the post card to change filters.");
      } else if (action === "customize") {
        closeLightbox();
        openEntryStyleEditor(entry, lightboxCode);
      }
    });
  });

  $("#lightbox").classList.remove("hidden");
  requestAnimationFrame(() => syncCarouselHeight(carousel));
}

function closeLightbox() {
  $("#lightbox").classList.add("hidden");
  $("#lightbox-stage").innerHTML = "";
  $("#lightbox-sidebar").innerHTML = "";
  lightboxEntry = null;
  lightboxCode = "";
}

/* ============ 7. init ============ */

/** Wire a helper action to every element carrying its .js-* class
 *  (desktop rail, mobile bottom nav, and header buttons share them). */
function wireAction(selector, handler) {
  document.querySelectorAll(selector).forEach((el) => el.addEventListener("click", handler));
}

function wireEvents() {
  $("#form-create").addEventListener("submit", handleCreate);
  $("#form-join").addEventListener("submit", handleJoin);

  wireAction(".js-home", () => goHome());
  wireAction(".js-copy-link", () => copyInviteLink());
  wireAction(".js-switch", () => openSwitcher());
  wireAction(".js-throwback", () => openThrowback());
  wireAction(".js-new-entry", () => openComposerSmart());
  wireAction(".js-customize", () => openCustomize());
  wireAction(".js-theme", () => toggleTheme());
  // Shared rail / header buttons.
  wireAction(".js-new-journal", () => openCreateModal());
  wireAction(".js-join", () => openJoinModal());

  $("#btn-close-switcher").addEventListener("click", closeSwitcher);
  // "+ New Journal" opens the dedicated Create Journal modal from any
  // screen — it used to dump the user on the Home feed where the create
  // form is hidden once they have journals.
  $("#btn-new-from-switcher").addEventListener("click", openCreateModal);
  $("#btn-join-from-switcher").addEventListener("click", () => openJoinModal());
  $("#switcher-modal").addEventListener("click", (e) => {
    if (e.target.id === "switcher-modal") closeSwitcher();
  });

  $("#btn-close-join").addEventListener("click", closeJoinModal);
  $("#form-join-modal").addEventListener("submit", handleJoinModal);
  $("#join-modal").addEventListener("click", (e) => {
    if (e.target.id === "join-modal") closeJoinModal();
  });

  $("#btn-close-create").addEventListener("click", closeCreateModal);
  $("#form-create-modal").addEventListener("submit", handleCreateModal);
  $("#create-modal").addEventListener("click", (e) => {
    if (e.target.id === "create-modal") closeCreateModal();
  });

  $("#btn-close-composer").addEventListener("click", closeComposer);
  $("#composer-modal").addEventListener("click", (e) => {
    if (e.target.id === "composer-modal") closeComposer();
  });

  $("#btn-close-detail").addEventListener("click", closeDetail);
  $("#detail-modal").addEventListener("click", (e) => {
    if (e.target.id === "detail-modal") closeDetail();
  });

  $("#entry-photo").addEventListener("change", handleMediaPick);
  $("#entry-audio").addEventListener("change", handleAudioPick);
  $("#form-entry").addEventListener("submit", handleSaveEntry);

  $("#btn-close-comments").addEventListener("click", closeComments);
  $("#form-comment").addEventListener("submit", handleAddComment);
  $("#comments-modal").addEventListener("click", (e) => {
    if (e.target.id === "comments-modal") closeComments();
  });

  $("#btn-close-customize").addEventListener("click", closeCustomize);
  $("#btn-cancel-customize").addEventListener("click", closeCustomize);
  $("#customize-modal").addEventListener("click", (e) => {
    if (e.target.id === "customize-modal") closeCustomize();
  });
  $("#diary-avatar-input").addEventListener("change", handleDiaryAvatarPick);
  $("#diary-cover-input").addEventListener("change", handleDiaryCoverPick);
  $("#btn-remove-avatar").addEventListener("click", removeAvatar);
  $("#btn-remove-cover").addEventListener("click", removeCover);
  $("#btn-save-customize").addEventListener("click", handleSaveCustomize);

  $("#btn-close-modal").addEventListener("click", closeThrowback);
  $("#btn-close-reminder").addEventListener("click", closeReminderModal);
  $("#reminder-modal").addEventListener("click", (e) => {
    if (e.target.id === "reminder-modal") closeReminderModal();
  });
  $("#btn-another").addEventListener("click", openThrowback);
  $("#modal").addEventListener("click", (e) => {
    if (e.target.id === "modal") closeThrowback();
  });

  $("#btn-close-lightbox").addEventListener("click", closeLightbox);
  $("#lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") closeLightbox();
  });

  document.querySelectorAll("#filter-tabs button").forEach((btn) => {
    btn.addEventListener("click", () => setFilter(btn.dataset.filter));
  });

  document.querySelectorAll("#music-source-tabs button").forEach((btn) => {
    btn.addEventListener("click", () => setMusicSourceTab(btn.dataset.source));
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeThrowback();
      closeReminderModal();
      closeSwitcher();
      closeLightbox();
      closeDetail();
      closeComposer();
      closeComments();
      closeCustomize();
      closeCreateModal();
      closeJoinModal();
      const picker = document.getElementById("entry-target-modal");
      if (picker) picker.remove();
    }
  });

  // Window resizes change rendered image sizes — re-measure every carousel.
  window.addEventListener("resize", () => {
    document.querySelectorAll(".carousel").forEach(syncCarouselHeight);
  });
}

/**
 * Detail modal is now the full Post Detail view (openPostDetail) with the
 * carousel, Instagram-style action bar, caption, music player and inline
 * comments. This stub stays for deep-link wiring.
 */
function openDetail(entry) {
  openPostDetail(entry, state.room);
}

/**
 * Render the switchable journal list into a <ul>.
 * Works both inside the switcher modal.
 */
async function renderJournalList(listEl, { inModal }) {
  let journals = [];
  try {
    journals = await DB.listJournals(state.profile.rooms);
  } catch {
    /* offline: render an empty list rather than a broken one */
  }

  listEl.innerHTML = "";
  for (const j of journals) {
    const li = document.createElement("li");
    li.className = "journal-row" + (j.code === state.room ? " current" : "");
    li.dataset.room = j.code;
    const count = j.entryCount === 1 ? "1 entry" : `${j.entryCount} entries`;
    const s = j.settings || {};
    const icon = s.avatarAssetId
      ? `<img class="journal-row-icon-img" src="/api/assets/${s.avatarAssetId}" alt="">`
      : "";
    const initials = initialsOf(j.name);
    li.innerHTML = `
      <span class="journal-row-icon" aria-hidden="true">${icon || initials}</span>
      <span class="journal-row-info">
        <p class="journal-row-title">${escapeHtml(j.name)}</p>
        <span class="journal-row-meta">
          <span class="badge">${j.type === "private" ? "Private" : "Shared"}</span>
          <span class="journal-row-code">${j.code}</span>
          <span>· ${count}</span>
        </span>
      </span>
      <button class="journal-row-remove" data-room="${j.code}" title="Remove this journal" aria-label="Remove ${escapeHtml(j.name)}">✕</button>`;

    // Clicking the row switches; clicking remove leaves the row alone.
    li.addEventListener("click", async (e) => {
      if (e.target.closest(".journal-row-remove")) return;
      await enterRoom(j.code, state.profile.name || "");
    });
    li.querySelector(".journal-row-remove").addEventListener("click", (e) => {
      e.stopPropagation();
      removeJournal(j.code);
    });
    listEl.appendChild(li);
  }
}

async function init() {
  wireEvents();
  state.profile = DB.loadProfile();
  setTheme(
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
    { persist: false }
  );

  // An invite link (?room=CODE) always takes priority over anything saved
  // in localStorage — friends' links must land them in the shared journal.
  const room = roomFromUrl();
  if (room) {
    const journal = await DB.getJournal(room).catch(() => null);
    if (journal) {
      // Already saved locally: just open it.
      if (state.profile.rooms.includes(room)) {
        await enterRoom(room, state.profile.name || "");
        return;
      }
      // New room + we already have a display name: register as a member
      // via the join API (this saves the room to the local list too) and
      // open the journal immediately.
      const savedName = state.profile.name || "";
      if (savedName) {
        try {
          await DB.joinJournal(room, savedName);
        } catch {
          /* join failed (offline/rate-limited) — still open it read-side */
        }
        await enterRoom(room, savedName);
        return;
      }
      // New room + no display name yet: open the Join modal pre-filled
      // with the code so the user just types a name and clicks Join.
      await renderHome();
      showScreen("home");
      openJoinModal(room);
      return;
    }
    // The code doesn't match any journal — say so clearly instead of
    // silently dropping the user on the Home feed.
    toast("⚠️ That invite link points to a journal we couldn't find — double-check the link.");
  }

  // Reopen the journal I had open, so a refresh keeps me in place.
  if (state.profile.current) {
    const journal = await DB.getJournal(state.profile.current).catch(() => null);
    if (journal) {
      await enterRoom(state.profile.current, state.profile.name || "");
      return;
    }
  }

  await renderHome();
  showScreen("home");
  if (!state.profile.rooms.length && state.profile.name) {
    $("#create-your-name").value = state.profile.name;
  }
}

init().catch((err) => {
  console.error("App failed to start:", err);
  // Surface boot failures visibly — a dead app should never fail silently.
  toast("⚠️ App failed to start — " + (err && err.message ? err.message : err));
});
