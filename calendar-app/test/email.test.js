import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanEmailBody, htmlToText, isoFromDateHeader, parseDayWords, dayForEmail,
  findRef, messageIds, parseReplyCommand, addDaysToDay,
} from "../src/email.js";

test("cleanEmailBody keeps what you wrote, drops quotes and signatures", () => {
  const gmailReply = "delete\n\nOn Sun, Dec 6, 2026 at 11:19 PM upto <upto@example.com> wrote:\n> Saved a note\n> ref: upto-1a2b3c4d";
  assert.equal(cleanEmailBody(gmailReply), "delete");
  const wrapped = "private\n\nOn Sun, Dec 6, 2026 at 11:19 PM upto <upto@example.com>\nwrote:\n> old";
  assert.equal(cleanEmailBody(wrapped), "private");
  assert.equal(cleanEmailBody("Walk with Lauren\n\nSent from my iPhone"), "Walk with Lauren");
  assert.equal(cleanEmailBody("title\n\nbody here\n-- \nMaya"), "title\n\nbody here");
  assert.equal(cleanEmailBody("a\r\n\r\n\r\n\r\nb"), "a\n\nb");
  assert.equal(cleanEmailBody(""), "");
});

test("htmlToText", () => {
  assert.equal(htmlToText("<div>Hi&nbsp;there</div><div><br></div><div>second</div>"), "Hi there\n\nsecond");
  assert.equal(htmlToText("<p>keep</p><blockquote>quoted</blockquote>"), "keep");
});

test("isoFromDateHeader keeps the sender's offset", () => {
  assert.equal(isoFromDateHeader("Sun, 6 Dec 2026 23:19:29 -0500"), "2026-12-06T23:19:29-05:00");
  assert.equal(isoFromDateHeader("Mon, 07 Dec 2026 01:02 +0900"), "2026-12-07T01:02:00+09:00");
  assert.equal(isoFromDateHeader("7 Dec 2026 10:00:00 GMT"), "2026-12-07T10:00:00+00:00");
  assert.equal(isoFromDateHeader("garbage"), null);
  assert.equal(isoFromDateHeader(undefined), null);
});

test("parseDayWords", () => {
  const today = "2026-12-07";
  assert.equal(parseDayWords("today", today), "2026-12-07");
  assert.equal(parseDayWords("Yesterday", today), "2026-12-06");
  assert.equal(parseDayWords("12/3", today), "2026-12-03");
  assert.equal(parseDayWords("12/25", today), "2025-12-25"); // future without a year → last year
  assert.equal(parseDayWords("12/25/2026", today), "2026-12-25");
  assert.equal(parseDayWords("1/2/27", today), "2027-01-02");
  assert.equal(parseDayWords("Dec 3", today), "2026-12-03");
  assert.equal(parseDayWords("december 3, 2025", today), "2025-12-03");
  assert.equal(parseDayWords("2/31", today), null);
  assert.equal(parseDayWords("dinner with J", today), null);
  assert.equal(parseDayWords("", today), null);
});

test("addDaysToDay crosses months and years", () => {
  assert.equal(addDaysToDay("2026-01-01", -1), "2025-12-31");
  assert.equal(addDaysToDay("2026-02-28", 1), "2026-03-01");
});

test("dayForEmail: 5am rule, and the subject can move the day", () => {
  const now = "2026-12-07T12:00:00+00:00";
  assert.deepEqual(dayForEmail("Sun, 6 Dec 2026 23:19:29 -0500", "", now), { day: "2026-12-06", takenAt: "2026-12-06T23:19:29-05:00" });
  assert.equal(dayForEmail("Mon, 7 Dec 2026 02:30:00 -0500", "", now).day, "2026-12-06");
  assert.equal(dayForEmail("Mon, 7 Dec 2026 05:00:00 -0500", "", now).day, "2026-12-07");
  assert.deepEqual(dayForEmail("Mon, 7 Dec 2026 09:00:00 -0500", "yesterday", now), { day: "2026-12-06", takenAt: "2026-12-06T12:00:00-05:00" });
  assert.equal(dayForEmail("Mon, 7 Dec 2026 09:00:00 -0500", "12/3", now).day, "2026-12-03");
  assert.equal(dayForEmail("Mon, 7 Dec 2026 09:00:00 -0500", "Thoughts on trains", now).day, "2026-12-07");
  assert.equal(dayForEmail(undefined, "", now).day, "2026-12-07");
});

test("findRef and messageIds", () => {
  assert.equal(findRef("blah\n> ref: upto-1A2B3C4D\n"), "1a2b3c4d");
  assert.equal(findRef("nothing"), null);
  assert.deepEqual(messageIds("<a@x.com>", "<b@x.com> <a@x.com>"), ["a@x.com", "b@x.com"]);
  assert.deepEqual(messageIds(null, undefined), []);
});

test("parseReplyCommand", () => {
  const today = "2026-12-07";
  assert.deepEqual(parseReplyCommand("Delete\n\n> quoted", today), { action: "delete" });
  assert.deepEqual(parseReplyCommand("remove it.", today), { action: "delete" });
  assert.deepEqual(parseReplyCommand("private", today), { action: "audience", audience: 3 });
  assert.deepEqual(parseReplyCommand("just me", today), { action: "audience", audience: 3 });
  assert.deepEqual(parseReplyCommand("CF", today), { action: "audience", audience: 2 });
  assert.deepEqual(parseReplyCommand("close friends", today), { action: "audience", audience: 2 });
  assert.deepEqual(parseReplyCommand("friends", today), { action: "audience", audience: 1 });
  assert.deepEqual(parseReplyCommand("move to 12/3", today), { action: "move", day: "2026-12-03" });
  assert.deepEqual(parseReplyCommand("move to yesterday", today), { action: "move", day: "2026-12-06" });
  assert.deepEqual(parseReplyCommand("12/1", today), { action: "move", day: "2026-12-01" });
  assert.equal(parseReplyCommand("thanks!", today), null);
  assert.equal(parseReplyCommand("", today), null);
  assert.equal(parseReplyCommand("delete the second photo", today), null);
});
