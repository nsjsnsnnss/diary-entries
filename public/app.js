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
 *   4. actions   — user flows (create / join / add / delete …).
 *   5. render    — DOM updates.
 *   6. init      — wiring & URL params.
 *
 * Local device memory (localStorage): just the profile —
 * { name, current, rooms: [roomCode, …] } — the journals and
 * entries themselves live in PostgreSQL via the API.
 * ============================================================ */

/* ============ 1. DB (storage layer — server API) ============ */

const DB = {
  PROFILE_KEY: "diaryEntries.profile.v2",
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
      return await this._request(`/api/journals/${encodeURIComponent(code)}`);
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
   * [{ code, name, type, entryCount }] — no photos.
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

  /* ---- entries ---- */

  /** Add an entry to a journal (client-generated id used as key). */
  async addEntry(code, entry) {
    return this._request(`/api/journals/${encodeURIComponent(code)}/entries`, {
      method: "POST",
      body: entry,
    });
  },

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

/* ============ 3. state ============ */

const state = {
  room: "",      // current journal code
  name: "",      // current display name
  media: [],     // pending files in the composer form: { file, kind, previewUrl }
  journal: null, // cached journal object (entries included)
  profile: DB.loadProfile(),
  filter: "all", // timeline filter tab: all | media | reminders
};

/* ============ 4. actions ============ */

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
  let journal;
  try {
    journal = await safeAwait(DB.getJournal(code));
  } catch {
    return;
  }
  if (!journal) return;
  state.room = code;
  state.name = name;
  state.journal = journal;
  state.profile = DB.setCurrentRoom(code);
  renderJournal();
  showScreen("journal");
  closeSwitcher();
  if (fresh) toast("Journal created 🎉 Copy the link & share it!");
}

async function goHome() {
  state.room = "";
  state.name = "";
  state.journal = null;
  state.profile.current = null;
  DB.saveProfile();
  await renderLanding();
  showScreen("landing");
  closeSwitcher();
  if (roomFromUrl() && location.search) {
    history.replaceState(null, "", location.pathname);
  }
}

async function copyInviteLink() {
  const url = `${location.origin}${location.pathname}?room=${state.room}`;
  try {
    await navigator.clipboard.writeText(url);
    toast("Invite link copied");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast("Invite link copied");
    } catch {
      toast("Copy failed — link: " + url);
    }
    ta.remove();
  }
}

/* ---- composer modal ---- */

function openComposer() {
  $("#entry-author").value = state.name;
  $("#entry-date").value = todayStr();
  $("#composer-modal").classList.remove("hidden");
}

function closeComposer() {
  $("#composer-modal").classList.add("hidden");
}

/* ---- journal switching & removal ---- */

function openSwitcher() {
  if (!state.profile.rooms.length) {
    goHome();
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
    await renderLanding();
    showScreen("landing");
    closeSwitcher();
  } else {
    await renderLanding();
    if (!$("#switcher-modal").classList.contains("hidden")) {
      renderJournalList($("#switcher-list"), { inModal: true });
    }
  }
  toast("Journal removed 🗑️");
}

/* ---- media upload ---- */

const MAX_MEDIA = 5;
const MAX_VIDEO_BYTES = 15 * 1024 * 1024; // server enforces the same limit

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
  renderMediaPreviews();
}

function clearMedia() {
  for (const m of state.media) URL.revokeObjectURL(m.previewUrl);
  state.media = [];
  renderMediaPreviews();
  $("#entry-photo").value = "";
}

function renderMediaPreviews() {
  const wrap = $("#photo-previews");
  wrap.innerHTML = "";
  state.media.forEach((m, i) => {
    const div = document.createElement("div");
    div.className = "preview-item";
    const mediaEl = document.createElement(m.kind === "video" ? "video" : "img");
    mediaEl.src = m.previewUrl;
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
}

/* ---- add entry ---- */

async function handleAddEntry(e) {
  e.preventDefault();
  const text = $("#entry-text").value.trim();
  const date = $("#entry-date").value;
  const reminder = $("#entry-reminder").value || null;

  if (!text && state.media.length === 0) {
    toast("Write a little something or add a photo/video");
    return;
  }

  // Multipart upload: fields + up to 5 media files.
  const form = new FormData();
  form.append("id", eId());
  form.append("author", state.name);
  form.append("text", text);
  form.append("date", date || todayStr());
  if (reminder) form.append("reminder", reminder);
  for (const m of state.media) form.append("media", m.file, m.file.name);

  const saveBtn = $("#btn-save-entry");
  const originalLabel = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = "Uploading…";
  try {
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
    if (!res.ok) {
      throw new Error((data && data.error) || `Upload failed (${res.status})`);
    }
    $("#entry-text").value = "";
    $("#entry-reminder").value = "";
    clearMedia();
    closeComposer();
    state.journal = await DB.getJournal(state.room);
    renderTimeline();
    toast("Entry posted");
  } catch (err) {
    console.error(err);
    toast(`${err.message || "Upload failed — please try again."}`);
    /* keep the form filled so nothing is lost */
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = originalLabel;
  }
}

async function handleDelete(entryId) {
  const entry = state.journal.entries.find((x) => x.id === entryId);
  if (!entry) return;
  if (!confirm("Delete this memory? There's no undo 🥲")) return;
  try {
    await safeAwait(DB.deleteEntry(state.room, entryId));
  } catch {
    return;
  }
  state.journal = await DB.getJournal(state.room);
  renderTimeline();
  toast("Memory removed");
}

/* ---- throwback ---- */

function openThrowback() {
  const entries = state.journal.entries;
  if (!entries.length) {
    toast("No memories yet — add one first");
    return;
  }
  renderThrowback(entries[Math.floor(Math.random() * entries.length)]);
  $("#modal").classList.remove("hidden");
}

function closeThrowback() {
  $("#modal").classList.add("hidden");
}

/* ============ 5. render ============ */

function showScreen(which) {
  $("#screen-landing").classList.toggle("hidden", which !== "landing");
  $("#screen-journal").classList.toggle("hidden", which !== "journal");
}

async function renderLanding() {
  const card = $("#my-journals-card");
  let rooms = state.profile.rooms;
  try {
    // Drop rooms the server no longer knows about (e.g. deleted elsewhere).
    const list = await DB.listJournals(rooms);
    const liveCodes = new Set(list.map((j) => j.code));
    if (rooms.some((c) => !liveCodes.has(c))) {
      state.profile.rooms = rooms.filter((c) => liveCodes.has(c));
      if (!liveCodes.has(state.profile.current)) state.profile.current = null;
      DB.saveProfile();
      rooms = state.profile.rooms;
    }
  } catch {
    /* offline: show the local list as-is */
  }
  card.classList.toggle("hidden", rooms.length === 0);
  await renderJournalList($("#journals-list"), { inModal: false });
}

/**
 * Render the switchable journal list into a <ul>.
 * Works both on the landing page and inside the switcher modal.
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
    const initials = (j.name || "S")
      .split(/\s+/)
      .map((w) => w[0] || "")
      .join("")
      .slice(0, 2)
      .toUpperCase();
    li.innerHTML = `
      <span class="journal-row-icon" aria-hidden="true">${initials || "S"}</span>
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

function renderJournal() {
  const j = state.journal;
  $("#journal-name").textContent = j.name;
  $("#journal-code").textContent = j.code;
  $("#journal-type").textContent = j.type === "private" ? "Private" : "Shared";

  // Circular emblem: first letters of the journal name.
  const initials = (j.name || "S")
    .split(/\s+/)
    .map((w) => w[0] || "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
  $("#journal-emblem").textContent = initials || "S";

  const count = j.entries.length;
  $("#journal-meta").textContent =
    `${j.type === "private" ? "PRIVATE JOURNAL" : "SHARED JOURNAL"} · CODE: ${j.code} · ` +
    `${count === 1 ? "1 ENTRY" : `${count} ENTRIES`}`;

  $("#members-line").textContent =
    j.members.length > 1 ? `Kept by ${j.members.join(", ")}` : "Just you so far — invite your friends";
  $("#entry-date").value = todayStr();
  renderTimeline();
}

function isDue(entry) {
  return !!entry.reminder && entry.reminder <= todayStr();
}

/** True if the entry has any visual media (new media array or legacy photo). */
function entryMediaCount(entry) {
  return (entry.media ? entry.media.length : 0) + (entry.photo ? 1 : 0);
}

/** The lead media object for a tile (first image/video, or legacy photo). */
function entryLeadMedia(entry) {
  if (entry.media && entry.media.length) return entry.media[0];
  if (entry.photo) return { mimeType: "image/jpeg", url: entry.photo };
  return null;
}

/** Open a photo fullscreen in the lightbox. */
function openLightbox(src) {
  $("#lightbox-img").src = src;
  $("#lightbox").classList.remove("hidden");
}

function closeLightbox() {
  $("#lightbox").classList.add("hidden");
  $("#lightbox-img").src = "";
}

const PLAY_ICON = `<svg viewBox="0 0 12 12"><path d="M2 1.2v9.6l8-4.8z"/></svg>`;

/**
 * Timeline tile HTML: media entries show the lead photo/video at natural
 * aspect ratio with a counter pill; text-only entries render as editorial
 * quote cards. Captions appear on a hover overlay (desktop) or always
 * (touch, via CSS).
 */
function entryTileHtml(entry) {
  const mediaCount = entryMediaCount(entry);
  const lead = entryLeadMedia(entry);
  const isVideoLead = lead && lead.mimeType && lead.mimeType.startsWith("video/");
  const hasVideo = (entry.media || []).some((m) => m.mimeType && m.mimeType.startsWith("video/"));

  if (lead) {
    const mediaTag = isVideoLead
      ? `<video muted playsinline preload="metadata" src="${lead.url}"></video>`
      : `<img src="${lead.url}" alt="Memory photo by ${escapeHtml(entry.author)}" loading="lazy">`;
    const snippet = (entry.text || "").slice(0, 90);
    return `
      <div class="tile-media">
        ${mediaTag}
        ${mediaCount > 1 ? `<span class="media-count">1/${mediaCount}</span>` : ""}
        ${hasVideo ? `<span class="media-play">${PLAY_ICON}</span>` : ""}
        <div class="tile-overlay">
          <span class="ov-author">${escapeHtml(entry.author)}</span>
          <span class="ov-date">${prettyDate(entry.date)}</span>
          ${snippet ? `<p class="ov-text">${escapeHtml(snippet)}</p>` : ""}
        </div>
      </div>`;
  }

  // Text-only editorial quote card.
  return `
    <p class="tile-quote">${escapeHtml(entry.text || "")}</p>
    <div class="tile-meta">
      <span>${escapeHtml(entry.author)}</span>
      <span>· ${prettyDate(entry.date)}</span>
      ${
        entry.reminder
          ? `<span class="reminder-chip${isDue(entry) ? " due" : ""}">REVISIT ${prettyDate(entry.reminder)}</span>`
          : ""
      }
    </div>`;
}

/** Render the Entry Detail modal for one entry. */
function openDetail(entry) {
  const body = $("#detail-body");
  const mediaCount = entryMediaCount(entry);
  const items = [];

  if (entry.photo) {
    items.push({ mimeType: "image/jpeg", url: entry.photo });
  }
  for (const m of entry.media || []) items.push(m);

  const mediaHtml = items
    .map((m) => {
      if (m.mimeType && m.mimeType.startsWith("video/")) {
        return `<video controls playsinline preload="metadata" src="${m.url}"></video>`;
      }
      return `<img src="${m.url}" alt="Memory photo by ${escapeHtml(entry.author)}" data-lightbox>`;
    })
    .join("");

  body.innerHTML = `
    ${items.length ? `<div class="detail-media">${mediaHtml}</div>` : ""}
    <div class="detail-info">
      <p class="detail-meta">${escapeHtml(entry.author)} · ${prettyDate(entry.date)}${
        mediaCount > 1 ? ` · ${mediaCount} FILES` : ""
      }</p>
      <p class="detail-text">${escapeHtml(entry.text || "")}</p>
      <div class="detail-foot">
        ${
          entry.reminder
            ? `<span class="reminder-chip${isDue(entry) ? " due" : ""}">REVISIT ${prettyDate(entry.reminder)}</span>`
            : ""
        }
        <button class="btn-delete" data-id="${entry.id}">Remove</button>
      </div>
    </div>`;
  body.querySelectorAll("img[data-lightbox]").forEach((img) =>
    img.addEventListener("click", () => openLightbox(img.src))
  );
  body.querySelector(".btn-delete").addEventListener("click", () => {
    closeDetail();
    handleDelete(entry.id);
  });
  $("#detail-modal").classList.remove("hidden");
}

function closeDetail() {
  $("#detail-modal").classList.add("hidden");
}

/** Apply the active filter tab and re-render the timeline. */
function setFilter(filter) {
  state.filter = filter;
  document.querySelectorAll("#filter-tabs button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === filter);
  });
  renderTimeline();
}

function entriesPassFilter(entry) {
  if (state.filter === "media") return entryMediaCount(entry) > 0;
  if (state.filter === "reminders") return !!entry.reminder;
  return true; // "all"
}

function renderTimeline() {
  const j = state.journal;
  const entries = [...j.entries]
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .filter(entriesPassFilter);

  const dueEntries = entries.filter(isDue);
  const banner = $("#reminder-banner");
  if (dueEntries.length) {
    banner.textContent =
      dueEntries.length === 1
        ? `Time to revisit a memory — “${prettyDate(dueEntries[0].date)}” by ${dueEntries[0].author} is due today.`
        : `${dueEntries.length} memories are due for a revisit today.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const list = $("#timeline");
  list.innerHTML = "";
  $("#empty-state").classList.toggle("hidden", entries.length > 0);

  for (const entry of entries) {
    const li = document.createElement("li");
    const hasMedia = entryMediaCount(entry) > 0;
    li.className =
      "entry " + (hasMedia ? "entry-media" : "entry-text") + (isDue(entry) ? " entry-due" : "");
    li.dataset.id = entry.id;
    li.innerHTML = entryTileHtml(entry);
    // Whole tile opens the detail modal.
    li.addEventListener("click", (e) => {
      if (e.target.closest(".btn-delete")) return;
      openDetail(entry);
    });
    list.appendChild(li);
  }
}

/** Throwback reuses the timeline tile + detail rendering. */
function renderThrowback(entry) {
  $("#throwback-body").innerHTML = "";
  const li = document.createElement("li");
  const hasMedia = entryMediaCount(entry) > 0;
  li.className =
    "entry " + (hasMedia ? "entry-media" : "entry-text") + (isDue(entry) ? " entry-due" : "");
  li.innerHTML = entryTileHtml(entry);
  $("#throwback-body").appendChild(li);
}

/* ============ 6. init ============ */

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
  wireAction(".js-new-entry", () => openComposer());

  $("#btn-close-switcher").addEventListener("click", closeSwitcher);
  $("#btn-new-from-switcher").addEventListener("click", async () => {
    closeSwitcher();
    await goHome();
    $("#create-name").focus();
  });
  $("#switcher-modal").addEventListener("click", (e) => {
    if (e.target.id === "switcher-modal") closeSwitcher();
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
  $("#form-entry").addEventListener("submit", handleAddEntry);

  $("#btn-close-modal").addEventListener("click", closeThrowback);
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

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeThrowback();
      closeSwitcher();
      closeLightbox();
      closeDetail();
      closeComposer();
    }
  });
}

async function init() {
  wireEvents();
  state.profile = DB.loadProfile();

  // An invite link (?room=CODE) always takes priority: it either
  // rejoins instantly (if we know this room) or pre-fills the join form.
  const room = roomFromUrl();
  if (room) {
    const journal = await DB.getJournal(room).catch(() => null);
    if (journal) {
      if (state.profile.rooms.includes(room)) {
        await enterRoom(room, state.profile.name || "");
        return;
      }
      $("#join-code").value = room;
      $("#join-name").focus();
      await renderLanding();
      showScreen("landing");
      return;
    }
  }

  // Reopen the journal I had open, so a refresh keeps me in place.
  if (state.profile.current) {
    const journal = await DB.getJournal(state.profile.current).catch(() => null);
    if (journal) {
      await enterRoom(state.profile.current, state.profile.name || "");
      return;
    }
  }

  await renderLanding();
  showScreen("landing");
  if (state.profile.name) $("#create-your-name").value = state.profile.name;
  $("#create-your-name").focus();
}

init().catch((err) => {
  console.error("App failed to start:", err);
  // Surface boot failures visibly — a dead app should never fail silently.
  toast("⚠️ App failed to start — " + (err && err.message ? err.message : err));
});
