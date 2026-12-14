// Login + session cookies for the upto calendar (Phase 3).
//
// Three passwords, one per audience level (nested: a higher level sees everything below it):
//   PASSWORD_FRIENDS → 1 (friends)
//   PASSWORD_CLOSE   → 2 (close friends)
//   PASSWORD_ME      → 3 (only me: sees private posts too)
// The cookie holds "<level>.<expiry>.<signature>", signed with SESSION_SECRET (HMAC-SHA256),
// so it can't be edited to a higher level. No session table is needed.

export const SESSION_COOKIE = "upto_session";
export const SESSION_DAYS = 90;

const enc = new TextEncoder();

function b64url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

// Constant-time string compare (hash first so lengths don't leak).
export async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Which level a typed password unlocks, or 0. Checks every password so timing
// doesn't reveal which one matched. Empty/missing passwords never match.
export async function levelForPassword(password, env) {
  const pw = String(password || "");
  if (!pw) return 0;
  const table = [
    [3, env.PASSWORD_ME],
    [2, env.PASSWORD_CLOSE],
    [1, env.PASSWORD_FRIENDS],
  ];
  let level = 0;
  for (const [lvl, expected] of table) {
    if (!expected) continue;
    if ((await safeEqual(pw, expected)) && lvl > level) level = lvl;
  }
  return level;
}

export async function signSession(level, secret, now = Date.now(), days = SESSION_DAYS) {
  if (!secret) throw new Error("SESSION_SECRET is not set");
  const exp = Math.floor(now / 1000) + days * 86400;
  const body = `${level}.${exp}`;
  return `${body}.${await hmac(secret, body)}`;
}

// Returns the level (1–3) for a valid, unexpired token, else 0.
export async function verifySession(token, secret, now = Date.now()) {
  if (!token || !secret) return 0;
  const m = /^([123])\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(token));
  if (!m) return 0;
  const [, level, exp, sig] = m;
  if (Number(exp) * 1000 < now) return 0;
  if (!(await safeEqual(sig, await hmac(secret, `${level}.${exp}`)))) return 0;
  return Number(level);
}

export function readCookie(header, name) {
  for (const part of String(header || "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

export function sessionCookie(token, days = SESSION_DAYS) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${days * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

// Turn a DB row into what the calendar page needs. Never includes storage keys.
export function postForClient(row) {
  const out = {
    id: row.id,
    day: row.day,
    time: String(row.taken_at || "").slice(11, 16),
    kind: row.kind,
    audience: row.audience,
  };
  if (row.kind === "note") {
    out.title = row.title || "";
    out.text = row.body || "";
    out.unfinished = !!row.unfinished;
  } else {
    out.src = `/media/${row.id}`;
    if (row.poster_key) out.poster = `/media/${row.id}?poster=1`;
    if (row.width && row.height) { out.width = row.width; out.height = row.height; }
    if (row.body) out.caption = row.body;
  }
  return out;
}

// Like postForClient for a whole list, plus: a note sent in the same batch as
// photos/videos is shown as a caption under one of them (`notes` on that photo)
// instead of on its own. With several photos, one is picked at random, seeded by
// the note's id so it stays put between page loads. Only photos on the note's own
// day count (batch-done moves the note there), so both always come back in the
// same ?from=&to= range and the note is never shown twice.
export function postsForClient(rows) {
  const media = new Map(); // "batch|day" → photo/video rows, in id order so the pick doesn't depend on row order
  for (const r of rows) {
    if (r.kind === "note" || !r.batch_id) continue;
    const k = `${r.batch_id}|${r.day}`;
    if (!media.has(k)) media.set(k, []);
    media.get(k).push(r);
  }
  for (const list of media.values()) list.sort((a, b) => (a.id < b.id ? -1 : 1));
  const notesFor = new Map(); // photo id → [{ title, text }]
  const captioned = new Set();
  for (const r of rows) {
    const list = r.kind === "note" && r.batch_id && media.get(`${r.batch_id}|${r.day}`);
    if (!list) continue;
    const photo = list[hash(r.id) % list.length];
    if (!notesFor.has(photo.id)) notesFor.set(photo.id, []);
    notesFor.get(photo.id).push({ title: r.title || "", text: r.body || "" });
    captioned.add(r.id);
  }
  return rows.filter((r) => !captioned.has(r.id)).map((r) => {
    const out = postForClient(r);
    if (notesFor.has(r.id)) out.notes = notesFor.get(r.id);
    return out;
  });
}

// FNV-1a: a small, stable string hash
function hash(s) {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

// Validate a ?from=&to= range (YYYY-MM-DD), at most `maxDays` long.
export function parseRange(from, to, maxDays = 70) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from || "") || !re.test(to || "")) return null;
  const a = Date.parse(from + "T00:00:00Z"), b = Date.parse(to + "T00:00:00Z");
  if (!(b >= a) || (b - a) / 86400000 > maxDays) return null;
  return { from, to };
}
