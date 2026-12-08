// Pure helpers for email intake (Phase 2). No Worker APIs here, so they're unit-tested.

import { DAY_START_HOUR } from "./logic.js";

/**
 * The part of an email body you actually wrote: drops quoted replies
 * ("On … wrote:", "> …", Outlook "From:" blocks), signatures ("-- ")
 * and "Sent from my iPhone".
 */
export function cleanEmailBody(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    // Gmail/Apple quote header, sometimes wrapped onto two lines
    if (/^On .+wrote:$/i.test(t)) break;
    if (/^On .+/i.test(t) && /wrote:$/i.test((lines[i + 1] || "").trim()) && t.length < 200) break;
    if (/^-{2,}\s*(Original|Forwarded) Message\s*-{2,}$/i.test(t)) break;
    if (/^From: .+/.test(t) && /^(Sent|Date): /.test((lines[i + 1] || "").trim())) break;
    if (line === "-- " || t === "--") break;
    if (/^Sent from my (iPhone|iPad|phone|Android)/i.test(t)) break;
    if (/^Get Outlook for /i.test(t)) break;
    if (t.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Very small HTML → text fallback for mail with no text part. */
export function htmlToText(html) {
  return String(html ?? "")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")   // quoted replies
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * An email Date header → ISO 8601 keeping the sender's own offset, which is what
 * dayFor() needs. "Sun, 6 Dec 2026 23:19:29 -0500" → "2026-12-06T23:19:29-05:00".
 * Returns null if it can't be read.
 */
export function isoFromDateHeader(header) {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|GMT|UT|UTC|Z)?/.exec(String(header ?? ""));
  if (!m) return null;
  const mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[2].toLowerCase());
  if (mon < 0) return null;
  const p2 = (n) => String(n).padStart(2, "0");
  const off = !m[7] || /^(GMT|UT|UTC|Z)$/i.test(m[7]) ? "+00:00" : `${m[7].slice(0, 3)}:${m[7].slice(3)}`;
  return `${m[3]}-${p2(mon + 1)}-${p2(m[1])}T${p2(m[4])}:${m[5]}:${p2(m[6] || 0)}${off}`;
}

// "2026-12-06" + n days, in plain calendar arithmetic (no time zones involved).
export function addDaysToDay(day, n) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * A day written by hand, relative to `today` (YYYY-MM-DD):
 * "today", "yesterday", "12/3", "12/3/26", "12/3/2026", "Dec 3". Returns YYYY-MM-DD or null.
 * Without a year, a date later than today means last year (you're writing about the past).
 */
export function parseDayWords(text, today) {
  const t = String(text ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
  if (!t) return null;
  if (t === "today") return today;
  if (t === "yesterday") return addDaysToDay(today, -1);
  const [ty] = today.split("-").map(Number);
  const p2 = (n) => String(n).padStart(2, "0");
  const pick = (mo, d, y) => {
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
    let year = y ? (y < 100 ? 2000 + y : y) : ty;
    let day = `${year}-${p2(mo)}-${p2(d)}`;
    if (!y && day > today) day = `${year - 1}-${p2(mo)}-${p2(d)}`;
    // reject impossible dates like 2/31
    const check = new Date(day + "T12:00:00Z");
    return check.toISOString().slice(0, 10) === day ? day : null;
  };
  let m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(t);
  if (m) return pick(+m[1], +m[2], m[3] ? +m[3] : null);
  m = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?$/.exec(t);
  if (m) {
    const mo = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[1]) + 1;
    return mo ? pick(mo, +m[2], m[3] ? +m[3] : null) : null;
  }
  return null;
}

/**
 * The diary day an email belongs to: the sender's local date from the Date header,
 * minus one day before 5am. The subject can move it: "yesterday", "12/3", "Dec 3".
 * Returns { day, takenAt } where takenAt is ISO with offset.
 */
export function dayForEmail(dateHeader, subject, fallbackNowIso) {
  const iso = isoFromDateHeader(dateHeader) || fallbackNowIso;
  const localDate = iso.slice(0, 10);
  const hour = Number(iso.slice(11, 13));
  const natural = hour < DAY_START_HOUR ? addDaysToDay(localDate, -1) : localDate;
  const override = parseDayWords(subject, natural);
  if (!override || override === natural) return { day: natural, takenAt: iso };
  // Written about another day: file it there at noon, keeping the sender's offset.
  return { day: override, takenAt: `${override}T12:00:00${iso.slice(19) || "+00:00"}` };
}

/** "ref: upto-1a2b3c4d" printed in our confirmation emails → "1a2b3c4d". */
export function findRef(text) {
  const m = /ref:\s*upto-([0-9a-f]{8})/i.exec(String(text ?? ""));
  return m ? m[1].toLowerCase() : null;
}

/** Message-IDs from In-Reply-To / References headers, without <>. */
export function messageIds(...headers) {
  return [...new Set(headers.flat().filter(Boolean).join(" ").match(/<[^<>\s]+>/g) || [])]
    .map((s) => s.slice(1, -1));
}

/**
 * What a reply to a confirmation email asks for, from its first line:
 *   delete / remove                 → { action: "delete" }
 *   private / priv / just me / me   → { action: "audience", audience: 3 }
 *   close / cf / close friends      → { action: "audience", audience: 2 }
 *   friends / public                → { action: "audience", audience: 1 }
 *   move to 12/3 / move to yesterday / 12/3 → { action: "move", day }
 * Returns null when the reply isn't one of those.
 */
export function parseReplyCommand(text, today) {
  const first = String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  const t = first.toLowerCase().replace(/[.!]+$/, "").trim();
  if (/^(delete|remove|delete (it|this|them)|remove (it|this|them))$/.test(t)) return { action: "delete" };
  if (/^(private|priv|just me|only me|me)$/.test(t)) return { action: "audience", audience: 3 };
  if (/^(close|cf|close friends)$/.test(t)) return { action: "audience", audience: 2 };
  if (/^(friends|public|friends and family|friends & family)$/.test(t)) return { action: "audience", audience: 1 };
  const m = /^(?:move(?: it| this| them)? to\s+)?(.+)$/.exec(t);
  const day = m && parseDayWords(m[1], today);
  if (day) return { action: "move", day };
  return null;
}
