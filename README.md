# [Shared Diary Entries] 📔

A lightweight shared memory journal built for **me and my friends** to save
moments, photos, and notes in one place — and resurface old memories anytime.

**Live App:** [https://diary-entries-production.up.railway.app](https://diary-entries-production.up.railway.app)

> Built for the **ILMUcode: Jom Bina Hackathon** (1–8 Dec 2026).

## Who It's For
**My bestfriends** — our best photos and memories always get buried in messy
WhatsApp chats and forgotten. This gives us a private, shared scrapbook we can
open in seconds without needing to create accounts.

## Core Features (MVP)
1. **Private & Shared Journals via Invite Code:** Create a private journal or a
   shared friend-group room. Friends join using a simple room code or shareable
   link and type their name — no login wall.
2. **Shared Memory Timeline:** Add diary entries with text, dates, and up to 5
   photos and short videos (15 MB each) so everyone in the group can contribute
   to the same timeline. Photos are compressed in the browser before upload;
   videos stream with HTTP Range support.
3. **Random Throwback:** Click one button to resurface a random past entry with
   its photos, videos and attached song — with real sound.
4. **Instagram-Style Home Feed:** A unified chronological feed of every entry
   across all your diaries, topped by a horizontally scrollable "Diaries" bar
   of circular gradient-ring avatars.
5. **Interactive Multi-Image Carousel:** Smooth slide transitions with left /
   right arrows, right-side tap-to-advance, and pagination dots.
6. **VSCO-Style Labeled Action Panel:** Every post carries a right-side action
   column with explicit uppercase labels — LIKE, COMMENT, MUSIC, FILTER,
   CUSTOMIZE, SHARE, EDIT, DELETE.
7. **Custom Music per Entry:** Attach a song by audio upload or direct URL,
   with a custom title and artist; posts render a compact player with
   play/pause, progress bar, and time.
8. **Photo Filters:** Pick from Original, Warm, Vintage, Film, B&W, Fade,
   Vivid, and Sepia when posting (or afterwards via the FILTER action); the
   choice is stored per entry and applied in the feed, carousel, and lightbox.
9. **Deep Customization:** Each diary has an editable look — profile picture,
   cover image or gradient, font, accent color, and draggable stickers — and
   each entry can set its own font, text color, card tint, and stickers.
   Everything is stored server-side so all visitors see the same design.
10. **Dark & Light Mode:** A global toggle (persisted in `localStorage`) themes
    every surface via CSS variables.

## Tech Stack
* **Frontend:** HTML, CSS, JavaScript (plain, no build step)
* **Backend:** Node.js, Express (`server.js`)
* **Database:** PostgreSQL (media stored as BYTEA in `entry_media`)
* **Hosting:** Railway

## How to Test
1. Open [https://diary-entries-production.up.railway.app](https://diary-entries-production.up.railway.app).
2. Click **+ New Journal** to create a shared journal and add an entry with photos or a short video (up to 5 files, 15 MB each).
3. Copy the invite link and open it in an incognito tab or on your phone to test real-time cross-device syncing.
4. Add a second entry, then click **Random Throwback** to pull up a random memory.

## Live Demo
- **Live Link:** `[Coming soon — deploying on Day 5]`
- **Demo Video:** `[Coming soon — 2-minute walkthrough]`

## Proof of Real-World Use
`[Will be updated on Day 6 with screenshots and feedback from real users]`

## Deploy on Railway

1. Push this folder to a GitHub repository.
2. In Railway, create a new project → **Deploy from GitHub repo** and pick it.
3. Add a **PostgreSQL** service to the same project.
4. In your app service's **Variables** tab, add:

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   ```

   Railway usually injects this automatically when you reference the database.

5. Railway detects the `start` script (`node server.js`) and builds it.
   The tables (`journals`, `members`, `entries`, `entry_media`, `assets`,
   `entry_likes`, `entry_comments`) and the customization columns are created
   automatically on first boot.

6. Open the generated domain and share invite links (`?room=ABC123`) with
   your friends.

### Environment variables

| Variable       | Required | Purpose                                          |
| -------------- | -------- | ------------------------------------------------ |
| `DATABASE_URL` | yes      | PostgreSQL connection string                     |
| `PORT`         | no       | Defaults to 3000; Railway provides it            |

SSL is enabled automatically unless the connection string contains
`sslmode=disable` (Railway's internal plugin endpoint is plain TCP).

## Run locally

```bash
npm install
# point DATABASE_URL at any local Postgres, e.g.:
#   postgres://postgres:postgres@localhost:5432/diary
set DATABASE_URL=postgres://postgres:postgres@localhost:5432/diary   # Windows
npm start
```

Then open http://localhost:3000.

## API overview

| Method   | Route                                        | Purpose                              |
| -------- | -------------------------------------------- | ------------------------------------ |
| `GET`    | `/api/health`                                | Health check                         |
| `POST`   | `/api/journals`                              | Create a journal                     |
| `GET`    | `/api/journals?codes=A,B`                    | Switcher list (light, no photos)     |
| `GET`    | `/api/journals/:code`                        | Full journal + entries + media       |
| `POST`   | `/api/journals/:code/join`                   | Join under a display name            |
| `PATCH`  | `/api/journals/:code`                        | Save diary customization `settings`  |
| `GET`    | `/api/feed?codes=A,B&visitor=<uuid>`         | Unified cross-diary feed (newest first) |
| `POST`   | `/api/journals/:code/entries`                | Add an entry (multipart media/music) |
| `PATCH`  | `/api/journals/:code/entries/:id`            | Edit entry (text/style/music, optional new audio file) |
| `POST`   | `/api/journals/:code/entries/:id/like`       | Toggle like for a visitor            |
| `GET`    | `/api/journals/:code/entries/:id/comments`   | List comments                        |
| `POST`   | `/api/journals/:code/entries/:id/comments`   | Add a comment                        |
| `POST`   | `/api/assets`                                | Upload an avatar/cover image         |
| `GET`    | `/api/assets/:id`                            | Serve an avatar/cover image          |
| `GET`    | `/api/media/:id`                             | Serve a photo/video/audio (Range/206)|
| `DELETE` | `/api/journals/:code/entries/:id`            | Delete an entry                      |
| `DELETE` | `/api/journals/:code`                        | Delete a journal                     |

Each device keeps only a tiny local profile (display name + joined room
codes, plus an anonymous visitor id used for likes); all journal data lives
in PostgreSQL. Entry media (photos, videos, and audio) is stored as BYTEA in
the `entry_media` table — nothing touches the local filesystem, so it
survives Railway redeploys. Entries carry a `media` array of
`{ id, mimeType, url }`; older entries created with the single-photo format
keep rendering unchanged. Customization lives in additive `settings`/`music`
JSONB columns (`journals.settings`, `entries.settings`, `entries.music`) and
the new `assets`, `entry_likes`, and `entry_comments` tables — the schema
only ever grows via idempotent `IF NOT EXISTS` statements, so existing
entries are never migrated or touched.
