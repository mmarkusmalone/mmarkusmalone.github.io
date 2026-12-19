// Pure helpers for the upto diary. No Worker or Node APIs beyond Intl/Date,
// so they run the same under `node --test` and inside the Worker.

// A diary day starts at 05:00 local time: anything earlier belongs to the day before.
export const DAY_START_HOUR = 5;

export const AUDIENCE = { FRIENDS: 1, CLOSE: 2, PRIVATE: 3 };
export const AUDIENCE_LABEL = { 1: "friends", 2: "close friends", 3: "only me" };

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

const pad = (n, w = 2) => String(n).padStart(w, "0");

function formatOffset(min) {
  const sign = min < 0 ? "-" : "+";
  const a = Math.abs(min);
  return `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

// Wall-clock parts of `date` in IANA zone `tz`, plus that zone's UTC offset in minutes.
export function zonedParts(date, tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = {};
  for (const { type, value } of fmt.formatToParts(date)) p[type] = Number(value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offsetMin = Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second, offsetMin };
}

function shiftDay(y, mo, d, delta) {
  const t = new Date(Date.UTC(y, mo - 1, d + delta));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * Work out which diary day a timestamp belongs to.
 *
 * The local wall-clock time is read straight from the string (its own offset is
 * trusted, so a photo taken in Tokyo lands on the Tokyo day). If the string has
 * no offset, the wall-clock time is taken as local to `fallbackTz`. If it is
 * missing or unparseable, `now` in `fallbackTz` is used.
 *
 * Returns { day: "YYYY-MM-DD", hour: 0-23 (local), takenAt: ISO with offset,
 *           tzOffsetMin, usedFallback }.
 */
export function dayFor(iso, { fallbackTz = "America/New_York", now = new Date() } = {}) {
  let y, mo, d, h, mi, s, offsetMin;
  let usedFallback = false;
  const m = typeof iso === "string" ? ISO_RE.exec(iso.trim()) : null;

  if (m && validDate(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0))) {
    [y, mo, d, h, mi, s] = [+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0)];
    if (m[7]) {
      offsetMin = parseOffset(m[7]);
    } else {
      // No offset: interpret as wall-clock time in the fallback zone.
      const guess = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
      offsetMin = zonedParts(guess, fallbackTz).offsetMin;
      const refined = new Date(guess.getTime() - offsetMin * 60000);
      offsetMin = zonedParts(refined, fallbackTz).offsetMin;
    }
  } else {
    usedFallback = true;
    ({ y, mo, d, h, mi, s, offsetMin } = zonedParts(now, fallbackTz));
  }

  const day = h < DAY_START_HOUR ? shiftDay(y, mo, d, -1) : shiftDay(y, mo, d, 0);
  const takenAt = `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}${formatOffset(offsetMin)}`;
  return { day, hour: h, takenAt, tzOffsetMin: offsetMin, usedFallback };
}

function validDate(y, mo, d, h, mi, s) {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 60) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function parseOffset(str) {
  if (str.toUpperCase() === "Z") return 0;
  const sign = str[0] === "-" ? -1 : 1;
  const digits = str.slice(1).replace(":", "");
  const hh = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4) || 0);
  return sign * (hh * 60 + mm);
}

/**
 * Turn whatever the Shortcut (or a form) sends into 1/2/3. Unknown or empty → friends.
 */
export function parseAudience(value) {
  if (value === undefined || value === null) return AUDIENCE.FRIENDS;
  const v = String(value).trim().toLowerCase();
  if (["2", "close", "close friends", "close_friends", "closefriends"].includes(v)) return AUDIENCE.CLOSE;
  if (["3", "private", "priv", "only me", "just me", "me", "only_me"].includes(v)) return AUDIENCE.PRIVATE;
  return AUDIENCE.FRIENDS;
}

/** The most private of several audience levels wins. */
export function mostPrivate(...levels) {
  const nums = levels.flat().map(parseAudience);
  return nums.length ? Math.max(...nums) : AUDIENCE.FRIENDS;
}

/**
 * Email intake rule (Phase 2): look at which @mayamarkusmalone.com addresses a
 * message went to. friends@ < close@ < priv@ — most private wins. uf@ marks the
 * note unfinished, unless priv@ is also present (private notes are never shown
 * as "unfinished" to anyone, so the flag is pointless there).
 */
export function audienceFromAddresses(addresses) {
  const locals = (addresses || [])
    .map((a) => String(a).trim().toLowerCase().replace(/^.*</, "").replace(/>.*$/, ""))
    .map((a) => a.split("@")[0]);
  const tiers = [];
  if (locals.includes("friends")) tiers.push(AUDIENCE.FRIENDS);
  if (locals.includes("close")) tiers.push(AUDIENCE.CLOSE);
  if (locals.includes("priv")) tiers.push(AUDIENCE.PRIVATE);
  const audience = tiers.length ? Math.max(...tiers) : AUDIENCE.FRIENDS;
  const unfinished = locals.includes("uf") && !locals.includes("priv") ? 1 : 0;
  return { audience, unfinished };
}

/**
 * Split a note into title + body. The first line becomes the title only when it
 * is followed by a blank line and more text; otherwise the whole thing is body.
 */
export function splitNote(text) {
  const clean = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  const lines = clean.split("\n");
  if (lines.length >= 3 && lines[0].trim() && lines[1].trim() === "") {
    const body = lines.slice(2).join("\n").trim();
    if (body) return { title: lines[0].trim(), body };
  }
  return { title: null, body: clean };
}

/** Truthy-ish form/JSON values → 0/1. */
export function parseFlag(v) {
  if (v === true || v === 1) return 1;
  const s = String(v ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "on", "y"].includes(s) ? 1 : 0;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-05" → "Dec 5" */
export function dayLabel(day) {
  const [, mo, d] = day.split("-").map(Number);
  return `${MONTHS[mo - 1]} ${d}`;
}

/**
 * One-line summary for a batch confirmation email.
 * posts: [{ kind, day, audience }]
 * → "Saved 3 photos and a note to Dec 5 (friends)"
 */
export function batchSummary(posts) {
  if (!posts.length) return "Nothing saved";
  const count = (k) => posts.filter((p) => p.kind === k).length;
  const parts = [];
  const add = (n, one, many) => n && parts.push(n === 1 ? one : `${n} ${many}`);
  add(count("photo"), "1 photo", "photos");
  add(count("video"), "1 video", "videos");
  add(count("note"), "a note", "notes");
  const what = parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts.at(-1) : parts[0];

  const days = [...new Set(posts.map((p) => p.day))].sort();
  const where = days.length === 1
    ? dayLabel(days[0])
    : `${dayLabel(days[0])}–${dayLabel(days.at(-1))}`;
  const auds = [...new Set(posts.map((p) => AUDIENCE_LABEL[p.audience]))];
  return `Saved ${what} to ${where} (${auds.join(", ")})`;
}

/** File extension from a filename or MIME type. */
export function extFor(filename, mime, kind) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(filename || "");
  if (m) return m[1].toLowerCase();
  const byMime = {
    "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/heif": "heif",
    "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/quicktime": "mov",
  };
  return byMime[(mime || "").toLowerCase()] || (kind === "video" ? "mp4" : "jpg");
}

/**
 * What a file really is, from its first bytes: { kind: "photo"|"video", mime } or null.
 * The Shortcut can label a clip as an image or as octet-stream, so the bytes decide.
 */
export function sniffMedia(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "photo", mime: "image/jpeg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { kind: "photo", mime: "image/png" };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { kind: "photo", mime: "image/gif" };
  const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { kind: "photo", mime: "image/webp" };
  // ISO base media (MP4, MOV, HEIC): a box of type "ftyp" whose brand says which
  if (ascii(4, 4) === "ftyp") {
    const brand = ascii(8, 4);
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(brand)) return { kind: "photo", mime: "image/heic" };
    if (brand === "qt  ") return { kind: "video", mime: "video/quicktime" };
    return { kind: "video", mime: "video/mp4" }; // isom, mp41, mp42, M4V , avc1, …
  }
  // older QuickTime files start with a moov/mdat/wide/free box instead of ftyp
  if (/^(moov|mdat|wide|free|skip)$/.test(ascii(4, 4))) return { kind: "video", mime: "video/quicktime" };
  return null;
}

/** R2 key for a post's media: media/YYYY/MM/DD/<id>.<ext> (diary day). */
export function mediaKey(day, id, ext, suffix = "") {
  const [y, mo, d] = day.split("-");
  return `media/${y}/${mo}/${d}/${id}${suffix}.${ext}`;
}

// ---------------------------------------------------------------- email senders (Phase 2)

/** "a@x.com, B@Y.com" → ["a@x.com", "b@y.com"] */
export function parseAllowedSenders(list) {
  return String(list ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Bare, lowercased address from a From header value:
 *   "Alex <Alex@Example.com>" → "alex@example.com"
 * Returns null if there's no single plausible address.
 */
export function bareAddress(from) {
  const s = String(from ?? "").trim();
  if (!s) return null;
  const angle = /<([^<>]*)>\s*$/.exec(s);
  const addr = (angle ? angle[1] : s).trim().toLowerCase();
  return /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(addr) ? addr : null;
}

/** Exact, case-insensitive match of the From address against the allowlist. */
export function isAllowedSender(from, allowed) {
  const addr = bareAddress(from);
  if (!addr) return false;
  const list = Array.isArray(allowed) ? allowed.map((a) => String(a).trim().toLowerCase()) : parseAllowedSenders(allowed);
  return list.includes(addr);
}

/**
 * Does an Authentication-Results header show SPF or DKIM passing for the
 * sender's domain? Used with isAllowedSender so a spoofed From can't post.
 *   spf=pass  smtp.mailfrom=user@domain   (or a subdomain of it)
 *   dkim=pass header.d=domain             (or header.i=@domain)
 * `headers` may be one string or several (one per Authentication-Results header).
 */
export function authPassesFor(headers, from) {
  const addr = bareAddress(from);
  if (!addr) return false;
  const domain = addr.split("@")[1];
  const matches = (d) => {
    const v = String(d || "").toLowerCase().replace(/^.*@/, "").replace(/[;>\s].*$/, "");
    return v === domain || v.endsWith("." + domain);
  };
  const text = [headers].flat().filter(Boolean).join(";");
  // Split into individual results: each starts with method=result.
  const results = text.replace(/\([^)]*\)/g, " ").split(/;/).map((r) => r.trim());
  for (const r of results) {
    const m = /^(spf|dkim)\s*=\s*(\w+)/i.exec(r);
    if (!m || m[2].toLowerCase() !== "pass") continue;
    const method = m[1].toLowerCase();
    const props = [...r.matchAll(/([\w.-]+)\s*=\s*([^\s;()]+)/g)].map(([, k, v]) => [k.toLowerCase(), v]);
    for (const [k, v] of props) {
      if (method === "spf" && (k === "smtp.mailfrom" || k === "smtp.helo") && matches(v)) return true;
      if (method === "dkim" && (k === "header.d" || k === "header.i") && matches(v)) return true;
    }
  }
  return false;
}

/**
 * Notes sent in the same batch as photos/videos are about those photos, so they
 * take the photos' date and time (the latest one) instead of when they were sent.
 * Returns the notes that need to move: [{ id, day, taken_at, tz_offset_min }].
 */
export function notesFollowMedia(posts) {
  const media = posts.filter((p) => p.kind === "photo" || p.kind === "video");
  if (!media.length) return [];
  const anchor = media.reduce((a, b) => (Date.parse(b.taken_at) > Date.parse(a.taken_at) ? b : a));
  return posts
    .filter((p) => p.kind === "note" && (p.day !== anchor.day || p.taken_at !== anchor.taken_at))
    .map((p) => ({ id: p.id, day: anchor.day, taken_at: anchor.taken_at, tz_offset_min: anchor.tz_offset_min }));
}
