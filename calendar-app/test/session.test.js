import { test } from "node:test";
import assert from "node:assert/strict";
import {
  levelForPassword, signSession, verifySession, readCookie, postForClient, parseRange, safeEqual,
} from "../src/session.js";

const env = { PASSWORD_FRIENDS: "pw-friends", PASSWORD_CLOSE: "pw-close", PASSWORD_ME: "pw-me" };
const SECRET = "test-secret-0123456789";

test("each password unlocks its own level", async () => {
  assert.equal(await levelForPassword("pw-friends", env), 1);
  assert.equal(await levelForPassword("pw-close", env), 2);
  assert.equal(await levelForPassword("pw-me", env), 3);
});

test("wrong, empty or near-miss passwords unlock nothing", async () => {
  for (const pw of ["", "nope", "pw-me ", "PW-ME", "pw-m", undefined, null]) {
    assert.equal(await levelForPassword(pw, env), 0, String(pw));
  }
});

test("a missing password secret never matches an empty input", async () => {
  assert.equal(await levelForPassword("", { PASSWORD_FRIENDS: "" }), 0);
  assert.equal(await levelForPassword("x", {}), 0);
});

test("a signed session verifies to its level", async () => {
  for (const lvl of [1, 2, 3]) {
    const t = await signSession(lvl, SECRET, 1_000_000_000_000);
    assert.equal(await verifySession(t, SECRET, 1_000_000_000_000 + 1000), lvl);
  }
});

test("a session can't be raised to a higher level", async () => {
  const t = await signSession(1, SECRET, 1_000_000_000_000);
  const forged = "3" + t.slice(1);
  assert.equal(await verifySession(forged, SECRET, 1_000_000_000_000), 0);
});

test("expired, wrong-secret and garbage sessions are rejected", async () => {
  const now = 1_000_000_000_000;
  const t = await signSession(2, SECRET, now, 90);
  assert.equal(await verifySession(t, SECRET, now + 91 * 86400000), 0);
  assert.equal(await verifySession(t, "other-secret", now), 0);
  for (const bad of ["", "x", "2.abc.def", "4.9999999999.abc", null]) {
    assert.equal(await verifySession(bad, SECRET, now), 0, String(bad));
  }
});

test("signing without a secret fails loudly", async () => {
  await assert.rejects(() => signSession(1, ""));
});

test("readCookie finds the named cookie", () => {
  assert.equal(readCookie("a=1; upto_session=3.5.sig; b=2", "upto_session"), "3.5.sig");
  assert.equal(readCookie("upto_sessionx=1", "upto_session"), null);
  assert.equal(readCookie("", "upto_session"), null);
});

test("postForClient hides storage keys and shapes notes and media", () => {
  const photo = postForClient({ id: "p1", day: "2026-12-05", taken_at: "2026-12-05T15:28:54-05:00", kind: "photo", audience: 2, media_key: "media/x.jpg", width: 10, height: 20 });
  assert.deepEqual(photo, { id: "p1", day: "2026-12-05", time: "15:28", kind: "photo", audience: 2, src: "/media/p1", width: 10, height: 20 });
  assert.ok(!JSON.stringify(photo).includes("media/x.jpg"));
  const note = postForClient({ id: "n1", day: "2026-12-06", taken_at: "2026-12-06T23:19:29-05:00", kind: "note", audience: 3, title: "T", body: "B", unfinished: 1 });
  assert.deepEqual(note, { id: "n1", day: "2026-12-06", time: "23:19", kind: "note", audience: 3, title: "T", text: "B", unfinished: true });
});

test("parseRange accepts sane ranges only", () => {
  assert.deepEqual(parseRange("2026-11-01", "2026-12-12"), { from: "2026-11-01", to: "2026-12-12" });
  assert.equal(parseRange("2026-12-12", "2026-11-01"), null);
  assert.equal(parseRange("2026-01-01", "2026-12-31"), null);
  assert.equal(parseRange("2026-1-1", "2026-01-02"), null);
  assert.equal(parseRange("x", "y"), null);
});

test("safeEqual", async () => {
  assert.equal(await safeEqual("a", "a"), true);
  assert.equal(await safeEqual("a", "b"), false);
});
