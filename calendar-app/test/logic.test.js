import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayFor, parseAudience, mostPrivate, audienceFromAddresses, splitNote,
  parseFlag, batchSummary, dayLabel, extFor, mediaKey, sniffMedia,
  isAllowedSender, bareAddress, parseAllowedSenders, authPassesFor,
} from "../src/logic.js";

test("after 5am stays on the same day", () => {
  const r = dayFor("2026-12-05T14:03:22-05:00");
  assert.equal(r.day, "2026-12-05");
  assert.equal(r.hour, 14);
  assert.equal(r.tzOffsetMin, -300);
  assert.equal(r.takenAt, "2026-12-05T14:03:22-05:00");
});

test("exactly 05:00 starts the new day; 04:59 is still yesterday", () => {
  assert.equal(dayFor("2026-12-05T05:00:00-05:00").day, "2026-12-05");
  assert.equal(dayFor("2026-12-05T04:59:59-05:00").day, "2026-12-04");
});

test("midnight to 4:59 rolls back to the previous day", () => {
  for (const t of ["00:00", "00:30", "02:15", "04:59"]) {
    const r = dayFor(`2026-12-06T${t}:00-05:00`);
    assert.equal(r.day, "2026-12-05", t);
  }
  assert.equal(dayFor("2026-12-06T00:00:00-05:00").hour, 0);
});

test("rollback crosses month and year boundaries", () => {
  assert.equal(dayFor("2027-01-01T01:00:00-05:00").day, "2026-12-31");
  assert.equal(dayFor("2026-03-01T03:00:00-05:00").day, "2026-02-28");
  assert.equal(dayFor("2028-03-01T03:00:00-05:00").day, "2028-02-29"); // leap year
});

test("the offset in the string decides the local day, not the server zone", () => {
  // Same instant, three zones.
  assert.equal(dayFor("2026-12-05T03:00:00Z").day, "2026-12-04");          // 3am UTC
  assert.equal(dayFor("2026-12-05T12:00:00+09:00").day, "2026-12-05");     // noon Tokyo
  assert.equal(dayFor("2026-12-04T22:00:00-05:00").day, "2026-12-04");     // 10pm NY
  // Half-hour and quarter-hour zones.
  const india = dayFor("2026-12-05T04:30:00+05:30");
  assert.equal(india.day, "2026-12-04");
  assert.equal(india.tzOffsetMin, 330);
  assert.equal(dayFor("2026-12-05T09:00:00+0545").tzOffsetMin, 345); // Nepal, no colon
  assert.equal(dayFor("2026-12-05T09:00:00+08").tzOffsetMin, 480);   // hours only
});

test("DST-ish offsets: summer -04:00 and winter -05:00 both work", () => {
  const summer = dayFor("2026-07-04T04:30:00-04:00");
  assert.equal(summer.day, "2026-07-03");
  assert.equal(summer.tzOffsetMin, -240);
  const winter = dayFor("2026-01-04T05:30:00-05:00");
  assert.equal(winter.day, "2026-01-04");
  assert.equal(winter.tzOffsetMin, -300);
});

test("no offset: wall clock is read in the fallback zone (with DST)", () => {
  const w = dayFor("2026-01-10T09:00:00", { fallbackTz: "America/New_York" });
  assert.equal(w.tzOffsetMin, -300);
  assert.equal(w.takenAt, "2026-01-10T09:00:00-05:00");
  const s = dayFor("2026-07-10 02:00", { fallbackTz: "America/New_York" });
  assert.equal(s.tzOffsetMin, -240);
  assert.equal(s.day, "2026-07-09");
});

test("missing or bad date falls back to now in the default zone", () => {
  const now = new Date("2026-12-06T08:30:00Z"); // 03:30 in New York
  for (const bad of [undefined, null, "", "yesterday", "2026-13-01T10:00:00Z", "2026-02-30T10:00:00Z"]) {
    const r = dayFor(bad, { fallbackTz: "America/New_York", now });
    assert.equal(r.usedFallback, true, String(bad));
    assert.equal(r.day, "2026-12-05", String(bad));
    assert.equal(r.hour, 3);
    assert.equal(r.takenAt, "2026-12-06T03:30:00-05:00");
  }
  const tokyo = dayFor(undefined, { fallbackTz: "Asia/Tokyo", now });
  assert.equal(tokyo.day, "2026-12-06");
  assert.equal(tokyo.hour, 17);
  assert.equal(tokyo.tzOffsetMin, 540);
});

test("fractional seconds are accepted and dropped", () => {
  assert.equal(dayFor("2026-12-05T14:03:22.517-05:00").takenAt, "2026-12-05T14:03:22-05:00");
});

test("audience parsing and defaults", () => {
  assert.equal(parseAudience(undefined), 1);
  assert.equal(parseAudience(""), 1);
  assert.equal(parseAudience("friends"), 1);
  assert.equal(parseAudience("Friends & family"), 1);
  assert.equal(parseAudience("nonsense"), 1);
  assert.equal(parseAudience("close"), 2);
  assert.equal(parseAudience("Close friends"), 2);
  assert.equal(parseAudience(2), 2);
  assert.equal(parseAudience("private"), 3);
  assert.equal(parseAudience("Just me"), 3);
  assert.equal(parseAudience("3"), 3);
});

test("most private wins", () => {
  assert.equal(mostPrivate("friends", "close"), 2);
  assert.equal(mostPrivate(["close", "private", "friends"]), 3);
  assert.equal(mostPrivate(), 1);
});

test("email address rule: tiers and uf@", () => {
  const d = "@mayamarkusmalone.com";
  assert.deepEqual(audienceFromAddresses([`friends${d}`]), { audience: 1, unfinished: 0 });
  assert.deepEqual(audienceFromAddresses([`friends${d}`, `close${d}`]), { audience: 2, unfinished: 0 });
  assert.deepEqual(audienceFromAddresses([`close${d}`, `priv${d}`, `friends${d}`]), { audience: 3, unfinished: 0 });
  assert.deepEqual(audienceFromAddresses([`uf${d}`]), { audience: 1, unfinished: 1 });
  assert.deepEqual(audienceFromAddresses([`close${d}`, `uf${d}`]), { audience: 2, unfinished: 1 });
  assert.deepEqual(audienceFromAddresses([`priv${d}`, `uf${d}`]), { audience: 3, unfinished: 0 });
  assert.deepEqual(audienceFromAddresses([`Alex <CLOSE${d}>`]), { audience: 2, unfinished: 0 });
  assert.deepEqual(audienceFromAddresses([]), { audience: 1, unfinished: 0 });
});

test("title/body split", () => {
  assert.deepEqual(splitNote("Ramen night\n\nBest broth of the trip."),
    { title: "Ramen night", body: "Best broth of the trip." });
  assert.deepEqual(splitNote("Ramen night\r\n\r\nline 1\r\nline 2"),
    { title: "Ramen night", body: "line 1\nline 2" });
  // No blank line → no title.
  assert.deepEqual(splitNote("one line\nanother"), { title: null, body: "one line\nanother" });
  assert.deepEqual(splitNote("just one line"), { title: null, body: "just one line" });
  // Title-like line with nothing after → body only.
  assert.deepEqual(splitNote("Heading\n\n   "), { title: null, body: "Heading" });
  assert.deepEqual(splitNote(""), { title: null, body: "" });
  assert.deepEqual(splitNote(undefined), { title: null, body: "" });
});

test("flags", () => {
  assert.equal(parseFlag(true), 1);
  assert.equal(parseFlag("yes"), 1);
  assert.equal(parseFlag("1"), 1);
  assert.equal(parseFlag("0"), 0);
  assert.equal(parseFlag(undefined), 0);
  assert.equal(parseFlag("No"), 0);
});

test("batch summary and labels", () => {
  assert.equal(dayLabel("2026-12-05"), "Dec 5");
  const p = (kind, day = "2026-12-05", audience = 1) => ({ kind, day, audience });
  assert.equal(batchSummary([p("photo"), p("photo"), p("photo")]), "Saved 3 photos to Dec 5 (friends)");
  assert.equal(batchSummary([p("photo"), p("note")]), "Saved 1 photo and a note to Dec 5 (friends)");
  assert.equal(batchSummary([p("photo", "2026-12-04", 2), p("video", "2026-12-05", 2), p("note", "2026-12-05", 2)]),
    "Saved 1 photo, 1 video and a note to Dec 4–Dec 5 (close friends)");
  assert.equal(batchSummary([]), "Nothing saved");
});

test("file extensions and media keys", () => {
  assert.equal(extFor("IMG_0001.JPG", "image/jpeg"), "jpg");
  assert.equal(extFor("", "video/quicktime", "video"), "mov");
  assert.equal(extFor(undefined, "", "video"), "mp4");
  assert.equal(mediaKey("2026-12-05", "abc", "jpg"), "media/2026/12/05/abc.jpg");
  assert.equal(mediaKey("2026-12-05", "abc", "jpg", "-poster"), "media/2026/12/05/abc-poster.jpg");
});

const ALLOWED = "a@example.com, b@example.org";

test("allowed senders: both addresses, display names, case", () => {
  assert.deepEqual(parseAllowedSenders(ALLOWED), ["a@example.com", "b@example.org"]);
  assert.equal(isAllowedSender("a@example.com", ALLOWED), true);
  assert.equal(isAllowedSender("b@example.org", ALLOWED), true);
  assert.equal(isAllowedSender("Alex <b@example.org>", ALLOWED), true);
  assert.equal(isAllowedSender('"Doe, Alex" <a@example.com>', ALLOWED), true);
  assert.equal(isAllowedSender("A@Example.COM", ALLOWED), true);
  assert.equal(isAllowedSender("Alex <B@Example.org>", ["b@example.org"]), true);
});

test("allowed senders: lookalikes and junk are rejected", () => {
  for (const bad of [
    "b@example.org.evil.com",
    "a@example.co",
    "xa@example.com",
    "b@example.or",
    "Alex <b@example.org.evil.com>",
    "b@example.org <attacker@evil.com>",
    "<b@example.org> attacker@evil.com",
    "b@example.org, attacker@evil.com",
    "", "   ", undefined, null, "Maya", "<>",
  ]) {
    assert.equal(isAllowedSender(bad, ALLOWED), false, String(bad));
  }
  assert.equal(isAllowedSender("b@example.org", ""), false);
  assert.equal(bareAddress(undefined), null);
});

test("authentication results: SPF or DKIM must pass for the sender's domain", () => {
  const okHeader =
    "mx.cloudflare.net; dkim=pass header.d=example.com header.s=20230601 header.b=abc; " +
    "dmarc=pass header.from=example.com policy.dmarc=none; " +
    "spf=pass (mx.cloudflare.net: domain of a@example.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=a@example.com";
  assert.equal(authPassesFor(okHeader, "Alex <a@example.com>"), true);

  // DKIM alone, subdomain signer.
  assert.equal(authPassesFor("mx.cloudflare.net; dkim=pass header.d=mail.example.org; spf=fail smtp.mailfrom=x@other.com",
    "b@example.org"), true);
  // SPF alone, several headers.
  assert.equal(authPassesFor(["mx; dkim=none", "mx; spf=pass smtp.mailfrom=bounce@example.org"], "b@example.org"), true);

  // Spoofs.
  assert.equal(authPassesFor("mx; dkim=pass header.d=evil.com; spf=pass smtp.mailfrom=a@evil.com", "b@example.org"), false);
  assert.equal(authPassesFor("mx; dkim=fail header.d=example.com; spf=softfail smtp.mailfrom=a@example.com",
    "a@example.com"), false);
  assert.equal(authPassesFor("mx; dkim=pass header.d=example.com.evil.com", "a@example.com"), false);
  assert.equal(authPassesFor("mx; dkim=pass header.d=notexample.com", "a@example.com"), false);
  // Domain hidden inside a comment doesn't count.
  assert.equal(authPassesFor("mx; spf=pass (smtp.mailfrom=x@example.com) smtp.mailfrom=x@evil.com", "a@example.com"), false);
  assert.equal(authPassesFor("", "a@example.com"), false);
  assert.equal(authPassesFor(undefined, "a@example.com"), false);
  assert.equal(authPassesFor(okHeader, ""), false);
});

test("notesFollowMedia: a note sent with photos takes the latest photo's date", async () => {
  const { notesFollowMedia } = await import("../src/logic.js");
  const posts = [
    { id: "p1", kind: "photo", day: "2026-11-20", taken_at: "2026-11-20T14:00:00-05:00", tz_offset_min: -300 },
    { id: "p2", kind: "photo", day: "2026-11-20", taken_at: "2026-11-20T16:30:00-05:00", tz_offset_min: -300 },
    { id: "n1", kind: "note", day: "2026-12-07", taken_at: "2026-12-07T21:00:00-05:00", tz_offset_min: -300 },
  ];
  assert.deepEqual(notesFollowMedia(posts), [
    { id: "n1", day: "2026-11-20", taken_at: "2026-11-20T16:30:00-05:00", tz_offset_min: -300 },
  ]);
  assert.deepEqual(notesFollowMedia(posts.filter((p) => p.kind === "note")), []);
  assert.deepEqual(notesFollowMedia(posts.slice(0, 2)), []);
});

// ---------------------------------------------------------------- sniffMedia

const bytes = (...parts) => {
  const out = [];
  for (const p of parts) typeof p === "string" ? out.push(...[...p].map((c) => c.charCodeAt(0))) : out.push(...p);
  while (out.length < 16) out.push(0);
  return new Uint8Array(out);
};

test("sniffMedia: JPEG is a photo", () => {
  assert.deepEqual(sniffMedia(bytes([0xff, 0xd8, 0xff, 0xe0])), { kind: "photo", mime: "image/jpeg" });
});

test("sniffMedia: iPhone .mov is a video", () => {
  assert.deepEqual(sniffMedia(bytes([0, 0, 0, 0x14], "ftypqt  ")), { kind: "video", mime: "video/quicktime" });
});

test("sniffMedia: MP4 brands are video", () => {
  for (const brand of ["isom", "mp42", "M4V "]) {
    assert.equal(sniffMedia(bytes([0, 0, 0, 0x20], "ftyp" + brand)).kind, "video", brand);
  }
});

test("sniffMedia: HEIC is a photo, not a video", () => {
  assert.deepEqual(sniffMedia(bytes([0, 0, 0, 0x18], "ftypheic")), { kind: "photo", mime: "image/heic" });
});

test("sniffMedia: unknown or tiny files give null", () => {
  assert.equal(sniffMedia(new Uint8Array([1, 2, 3])), null);
  assert.equal(sniffMedia(bytes("hello world!")), null);
});
