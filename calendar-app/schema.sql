-- upto diary schema (Cloudflare D1 / SQLite).
-- Apply locally:  npx wrangler d1 execute upto --local  --file=schema.sql
-- Apply remotely: npx wrangler d1 execute upto --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS posts (
  id            TEXT PRIMARY KEY,                 -- random UUID
  day           TEXT NOT NULL,                    -- YYYY-MM-DD diary day; before 05:00 local = previous day
  taken_at      TEXT NOT NULL,                    -- ISO 8601 with offset, local wall clock, e.g. 2026-12-05T14:03:22-05:00
  tz_offset_min INTEGER NOT NULL DEFAULT 0,       -- offset from UTC in minutes (-300 = EST)
  kind          TEXT NOT NULL CHECK (kind IN ('photo', 'video', 'note')),
  title         TEXT,
  body          TEXT,
  audience      INTEGER NOT NULL DEFAULT 1 CHECK (audience IN (1, 2, 3)), -- 1 friends, 2 close friends, 3 only me
  unfinished    INTEGER NOT NULL DEFAULT 0 CHECK (unfinished IN (0, 1)),
  source        TEXT NOT NULL CHECK (source IN ('shortcut', 'email')),
  media_key     TEXT,                             -- R2 key of the original photo/video
  poster_key    TEXT,                             -- R2 key of the video poster JPEG
  width         INTEGER,
  height        INTEGER,
  duration_s    REAL,
  batch_id      TEXT,                             -- groups one Shortcut run, for the confirmation email
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at    TEXT                              -- soft delete
);

CREATE INDEX IF NOT EXISTS posts_day   ON posts (day, taken_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS posts_batch ON posts (batch_id)      WHERE batch_id IS NOT NULL;

-- One row per (confirmation email, post). Phase 2 looks up the In-Reply-To
-- header of a reply here to know which posts the reply is editing.
CREATE TABLE IF NOT EXISTS confirmations (
  message_id TEXT NOT NULL,                       -- Message-ID of the email we sent, without <>
  ref        TEXT,                                -- short "ref: upto-xxxxxxxx" printed in the body (fallback match)
  post_id    TEXT NOT NULL REFERENCES posts (id),
  batch_id   TEXT,
  sent_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_id, post_id)
);

CREATE INDEX IF NOT EXISTS confirmations_post ON confirmations (post_id);
CREATE INDEX IF NOT EXISTS confirmations_ref  ON confirmations (ref);

-- Phase 2: each incoming email's Message-ID, so an email sent to two of our
-- addresses at once (delivered once per address) is only handled once.
CREATE TABLE IF NOT EXISTS emails_seen (
  message_id  TEXT PRIMARY KEY,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
