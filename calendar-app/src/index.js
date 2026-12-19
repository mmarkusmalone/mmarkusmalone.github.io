// upto — Cloudflare Worker: diary intake API (Phase 1).
//
//   POST /api/upload      photo/video from the iPhone Shortcut
//   POST /api/note        a text note from the Shortcut
//   POST /api/batch-done  end of one Shortcut run → one confirmation email
//
// Everything else is 404 for now. Later phases are stubbed below.

import { EmailMessage } from "cloudflare:email";
import PostalMime from "postal-mime";
import {
  dayFor, parseAudience, parseFlag, splitNote, batchSummary, notesFollowMedia,
  extFor, mediaKey, sniffMedia, AUDIENCE_LABEL, dayLabel,
  parseAllowedSenders, isAllowedSender, authPassesFor, audienceFromAddresses,
} from "./logic.js";
import {
  SESSION_COOKIE, levelForPassword, signSession, verifySession, readCookie,
  sessionCookie, clearCookie, postsForClient, parseRange,
} from "./session.js";
import {
  cleanEmailBody, htmlToText, dayForEmail, findRef, messageIds, parseReplyCommand, addDaysToDay,
} from "./email.js";

const MAX_VIDEO_SECONDS = 30;
const DURATION_GRACE = 0.5; // iOS reports a "30s" clip as 30.03 etc.

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname.replace(/\/+$/, "") || "/"}`;

    try {
      switch (route) {
        case "POST /api/upload":
          return (await authFail(request, env)) || (await handleUpload(request, env));
        case "POST /api/note":
          return (await authFail(request, env)) || (await handleNote(request, env));
        case "POST /api/batch-done":
          return (await authFail(request, env)) || (await handleBatchDone(request, env));

        // ---- Phase 4: public feed for the "Unfinished thoughts" page on mayamarkusmalone.com
        case "GET /api/unfinished":
          return handleUnfinished(request, env);

        // ---- Phase 3: the calendar, behind 3 passwords
        case "GET /login":
          return loginPage();
        case "POST /login":
          return handleLogin(request, env);
        case "POST /logout":
        case "GET /logout":
          return new Response(null, { status: 303, headers: { location: "/login", "set-cookie": clearCookie() } });
      }

      const level = await sessionLevel(request, env);
      if (route === "GET /api/session") return json({ level }, level ? 200 : 401);
      if (route === "GET /api/posts") return level ? handlePosts(url, env, level) : json({ error: "Log in first" }, 401);
      if (request.method === "GET" && url.pathname.startsWith("/media/")) {
        return level ? handleMedia(request, url, env, level) : new Response("Log in first", { status: 401 });
      }
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (!level) return Response.redirect(new URL("/login", url).toString(), 302);
        const page = await env.ASSETS.fetch(new Request(new URL("/", url), request));
        const res = new Response(page.body, page);
        res.headers.set("cache-control", "private, no-store");
        return res;
      }
      switch (route) {
        default:
          return json({ error: "Not found" }, 404);
      }
    } catch (err) {
      console.error(err);
      // Details go to the Worker log only; visitors just see a generic error.
      return json({ error: "Server error" }, 500);
    }
  },

  // Email intake: Cloudflare Email Routing sends mail for friends@ / close@ / priv@ / uf@ here.
  async email(message, env, ctx) {
    try {
      await handleEmail(message, env);
    } catch (err) {
      console.error("email intake failed:", err);
    }
  },
};

// ---------------------------------------------------------------- handlers

async function handleUpload(request, env) {
  const ctype = (request.headers.get("content-type") || "").toLowerCase();
  // Simple mode: the whole request body is the photo/video ("Request Body: File" in
  // the Shortcut), and the other fields ride along in the URL query string.
  if (/^(image|video)\/|^application\/octet-stream/.test(ctype)) return handleRawUpload(request, env, ctype);

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "Expected multipart/form-data" }, 400);
  }

  const photo = fileField(form.get("photo"));
  const video = fileField(form.get("video"));
  if (!photo && !video) return json({ error: "Send a file in a 'photo' or 'video' field" }, 400);
  if (photo && video) return json({ error: "Send either 'photo' or 'video', not both" }, 400);

  const file = video || photo;
  const buf = await file.arrayBuffer();
  // trust the bytes over the field name: a clip sent in the 'photo' field is still a clip
  const sniffed = sniffMedia(buf);
  const kind = sniffed?.kind || (video ? "video" : "photo");
  const contentType = sniffed?.mime || file.type || (kind === "video" ? "video/mp4" : "image/jpeg");
  const duration = numberOrNull(form.get("duration"));

  if (kind === "video" && duration !== null && duration > MAX_VIDEO_SECONDS + DURATION_GRACE) {
    return json({
      error: `Video is ${Math.round(duration)} seconds long; the limit is ${MAX_VIDEO_SECONDS} seconds. Trim it and try again.`,
    }, 400);
  }

  const when = dayFor(str(form.get("taken_at")), { fallbackTz: env.TZ_DEFAULT });
  const id = crypto.randomUUID();
  const ext = extFor(sniffed ? "" : file.name, contentType, kind);
  const key = mediaKey(when.day, id, ext);

  await env.MEDIA.put(key, buf, {
    httpMetadata: { contentType },
    customMetadata: { postId: id },
  });

  let posterKey = null;
  const poster = fileField(form.get("poster"));
  if (poster && kind === "video") {
    posterKey = mediaKey(when.day, id, "jpg", "-poster");
    await env.MEDIA.put(posterKey, await poster.arrayBuffer(), {
      httpMetadata: { contentType: poster.type || "image/jpeg" },
      customMetadata: { postId: id },
    });
  }

  const row = {
    id,
    day: when.day,
    taken_at: when.takenAt,
    tz_offset_min: when.tzOffsetMin,
    kind,
    title: null,
    body: str(form.get("caption")) || null,
    audience: parseAudience(str(form.get("audience"))),
    unfinished: parseFlag(str(form.get("unfinished"))),
    source: "shortcut",
    media_key: key,
    poster_key: posterKey,
    width: intOrNull(form.get("width")),
    height: intOrNull(form.get("height")),
    duration_s: kind === "video" ? duration : null,
    batch_id: batchId(form.get("batch")),
  };

  try {
    await insertPost(env, row);
  } catch (err) {
    // Don't leave orphaned files behind if the DB write fails.
    await env.MEDIA.delete([key, posterKey].filter(Boolean));
    throw err;
  }

  return json({ id, day: when.day, hour: when.hour, kind, audience: AUDIENCE_LABEL[row.audience] }, 201);
}

// Upload where the body is the file itself; metadata comes from the query string.
async function handleRawUpload(request, env, ctype) {
  const q = new URL(request.url).searchParams;
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return json({ error: "The upload was empty: set Request Body to File and pick the photo or video" }, 400);
  // the bytes decide; the header and ?kind= are only a fallback for formats we don't recognise
  const sniffed = sniffMedia(buf);
  const kind = sniffed?.kind || (ctype.startsWith("video/") || q.get("kind") === "video" ? "video" : "photo");
  const duration = numberOrNull(q.get("duration"));
  if (kind === "video" && duration !== null && duration > MAX_VIDEO_SECONDS + DURATION_GRACE) {
    return json({ error: `Video is ${Math.round(duration)} seconds long; the limit is ${MAX_VIDEO_SECONDS} seconds. Trim it and try again.` }, 400);
  }
  const when = dayFor(q.get("taken_at"), { fallbackTz: env.TZ_DEFAULT });
  const id = crypto.randomUUID();
  const contentType = sniffed?.mime
    || (ctype.startsWith("application/octet-stream") ? (kind === "video" ? "video/mp4" : "image/jpeg") : ctype.split(";")[0]);
  const key = mediaKey(when.day, id, extFor("", contentType, kind));
  await env.MEDIA.put(key, buf, { httpMetadata: { contentType }, customMetadata: { postId: id } });
  const row = {
    id, day: when.day, taken_at: when.takenAt, tz_offset_min: when.tzOffsetMin, kind,
    title: null, body: q.get("caption") || null,
    audience: parseAudience(q.get("audience")), unfinished: parseFlag(q.get("unfinished")),
    source: "shortcut", media_key: key, poster_key: null,
    width: intOrNull(q.get("width")), height: intOrNull(q.get("height")),
    duration_s: kind === "video" ? duration : null, batch_id: batchId(q.get("batch")),
  };
  try {
    await insertPost(env, row);
  } catch (err) {
    await env.MEDIA.delete(key);
    throw err;
  }
  return json({ id, day: when.day, hour: when.hour, kind, audience: AUDIENCE_LABEL[row.audience] }, 201);
}

async function handleNote(request, env) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "Expected a JSON body" }, 400);
  }
  const { title, body } = splitNote(data?.text ?? data?.note);
  if (!body) return json({ error: "Note text is empty" }, 400);

  const when = dayFor(data.written_at, { fallbackTz: env.TZ_DEFAULT });
  const id = crypto.randomUUID();
  const row = {
    id,
    day: when.day,
    taken_at: when.takenAt,
    tz_offset_min: when.tzOffsetMin,
    kind: "note",
    title,
    body,
    audience: parseAudience(data.audience),
    unfinished: parseFlag(data.unfinished),
    source: "shortcut",
    media_key: null,
    poster_key: null,
    width: null,
    height: null,
    duration_s: null,
    batch_id: batchId(data.batch),
  };
  await insertPost(env, row);
  return json({ id, day: when.day, hour: when.hour, kind: "note", title, audience: AUDIENCE_LABEL[row.audience] }, 201);
}

// The Shortcut sends the same `batch` value with every upload/note in one run,
// then calls this once. We send a single confirmation email for the batch.
// The upload itself already succeeded, so an email failure is reported but
// still returns 200.
async function handleBatchDone(request, env) {
  let batch = null;
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    batch = batchId((await request.json().catch(() => ({})))?.batch);
  } else if (type.includes("form")) {
    batch = batchId((await request.formData().catch(() => new FormData())).get("batch"));
  }
  if (!batch) batch = batchId(new URL(request.url).searchParams.get("batch"));
  if (!batch) return json({ error: "Missing 'batch'" }, 400);

  const { results: posts } = await env.DB
    .prepare(`SELECT id, kind, day, audience, title, taken_at, tz_offset_min FROM posts
              WHERE batch_id = ? AND deleted_at IS NULL ORDER BY rowid`)
    .bind(batch).all();
  if (!posts.length) return json({ error: "No posts in that batch" }, 404);

  // A note sent along with photos goes on the photos' day, not the day it was sent.
  const moves = notesFollowMedia(posts);
  if (moves.length) {
    await env.DB.batch(moves.map((m) => env.DB
      .prepare("UPDATE posts SET day = ?, taken_at = ?, tz_offset_min = ? WHERE id = ?")
      .bind(m.day, m.taken_at, m.tz_offset_min, m.id)));
    for (const m of moves) Object.assign(posts.find((p) => p.id === m.id), m);
  }

  const summary = batchSummary(posts);
  const { emailed, emailError } = await confirm(env, summary, posts, batch);
  return json({ ok: true, summary, count: posts.length, emailed, ...(emailError && { emailError }) });
}

// Send a confirmation email about `posts` and remember it, so replying to it can edit them.
async function confirm(env, summary, posts, batch = null, extraLines = []) {
  try {
    const { messageId, ref } = await sendConfirmation(env, summary, posts, extraLines);
    await env.DB.batch(posts.map((p) =>
      env.DB.prepare("INSERT OR IGNORE INTO confirmations (message_id, ref, post_id, batch_id) VALUES (?, ?, ?, ?)")
        .bind(messageId, ref, p.id, batch)));
    return { emailed: true };
  } catch (err) {
    console.error("confirmation email failed:", err);
    return { emailed: false, emailError: String(err?.message || err) };
  }
}

// ---------------------------------------------------------------- email intake (Phase 2)

async function handleEmail(message, env) {
  // 1. Gate: only the allowed senders, and only if SPF or DKIM proves it's really them.
  const allowed = parseAllowedSenders(env.ALLOWED_SENDERS);
  if (!allowed.length) { console.error("ALLOWED_SENDERS secret is not set; rejecting all email"); return; }
  const from = message.headers.get("from");
  const authResults = message.headers.get("authentication-results");
  if (!isAllowedSender(from, allowed) || !authPassesFor(authResults, from)) {
    console.log("email dropped: sender not allowed or not authenticated");
    return; // silently: no reply, no bounce
  }

  const raw = await new Response(message.raw).arrayBuffer();
  const mail = await PostalMime.parse(raw);
  const msgId = String(mail.messageId || message.headers.get("message-id") || crypto.randomUUID()).replace(/^<|>$/g, "");

  // Sending to two of our addresses at once (e.g. friends@ + uf@) delivers the same
  // email to this Worker once per address. Handle each Message-ID only once.
  const seen = await env.DB.prepare("INSERT OR IGNORE INTO emails_seen (message_id) VALUES (?)").bind(msgId).run();
  if (!seen.meta?.changes) return;

  const nowIso = new Date().toISOString().replace(/\.\d+Z$/, "+00:00");
  const written = cleanEmailBody(mail.text || htmlToText(mail.html));

  // 2. A reply to one of our confirmation emails → edit those posts.
  const replyIds = messageIds(message.headers.get("in-reply-to"), message.headers.get("references"));
  const ref = findRef(mail.text || mail.html);
  const targets = await confirmedPosts(env, replyIds, ref);
  if (targets.length) return applyReply(env, targets, written, dayForEmail(message.headers.get("date") || mail.date, "", nowIso).day);

  // 3. A new post. Which of our addresses it went to decides who sees it.
  const ours = [message.to, ...(mail.to || []), ...(mail.cc || []), ...(mail.bcc || [])]
    .map((a) => (typeof a === "string" ? a : a?.address)).filter(Boolean)
    .filter((a) => /@mayamarkusmalone\.com$/i.test(a));
  const locals = ours.map((a) => a.toLowerCase().split("@")[0]);
  // Only mail to one of the four posting addresses can create a post. Anything else
  // (e.g. a reply to upto@ that didn't match a confirmation) must never turn into a post.
  if (!locals.some((l) => ["friends", "close", "priv", "uf"].includes(l))) {
    if (replyIds.length || ref) {
      await confirm(env, "Couldn't tell which post that reply was about", [], null, [
        "Nothing was changed or posted.",
        "Reply directly to the confirmation email for the post you want to change.",
      ]);
    }
    return;
  }
  const { audience, unfinished } = audienceFromAddresses(ours);
  const when = dayForEmail(message.headers.get("date") || mail.date, mail.subject, nowIso);
  const tzOffsetMin = offsetMinutes(when.takenAt);
  const batch = `email-${crypto.randomUUID()}`;
  const posts = [];

  // Photos/videos attached to the email become posts too.
  for (const att of mail.attachments || []) {
    const type = String(att.mimeType || "").toLowerCase();
    if (!/^(image|video)\//.test(type) || att.disposition === "inline" && !att.filename) continue;
    const kind = type.startsWith("video/") ? "video" : "photo";
    const id = crypto.randomUUID();
    const key = mediaKey(when.day, id, extFor(att.filename, type, kind));
    await env.MEDIA.put(key, att.content, { httpMetadata: { contentType: type }, customMetadata: { postId: id } });
    const row = {
      id, day: when.day, taken_at: when.takenAt, tz_offset_min: tzOffsetMin, kind, title: null, body: null,
      audience, unfinished: 0, source: "email", media_key: key, poster_key: null,
      width: null, height: null, duration_s: null, batch_id: batch,
    };
    await insertPost(env, row);
    posts.push(row);
  }

  const { title, body } = splitNote(written);
  if (body) {
    const row = {
      id: crypto.randomUUID(), day: when.day, taken_at: when.takenAt, tz_offset_min: tzOffsetMin, kind: "note",
      title, body, audience, unfinished, source: "email", media_key: null, poster_key: null,
      width: null, height: null, duration_s: null, batch_id: batch,
    };
    await insertPost(env, row);
    posts.push(row);
  }
  if (!posts.length) return;

  const extra = [];
  if (unfinished) extra.push("Also posted to Unfinished thoughts (public).");
  else if (locals.includes("uf") && locals.includes("priv")) extra.push("Kept off Unfinished thoughts because it went to priv@.");
  await confirm(env, batchSummary(posts) + (unfinished ? " + Unfinished thoughts" : ""), posts, batch, extra);
}

// Posts covered by the confirmation email being replied to (by Message-ID, or the printed ref).
async function confirmedPosts(env, ids, ref) {
  if (!ids.length && !ref) return [];
  const clauses = [], binds = [];
  if (ids.length) { clauses.push(`c.message_id IN (${ids.map(() => "?").join(",")})`); binds.push(...ids); }
  if (ref) { clauses.push("c.ref = ?"); binds.push(ref); }
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT p.id, p.kind, p.day, p.audience, p.title, p.taken_at, p.media_key, p.poster_key
     FROM confirmations c JOIN posts p ON p.id = c.post_id
     WHERE (${clauses.join(" OR ")}) AND p.deleted_at IS NULL`).bind(...binds).all();
  return results;
}

async function applyReply(env, posts, written, today) {
  const cmd = parseReplyCommand(written, today);
  const ids = posts.map((p) => p.id);
  const inList = ids.map(() => "?").join(",");
  if (!cmd) {
    return confirm(env, "Didn't catch that", posts, null, [
      "Reply with one of these as the first line:",
      "  delete · private · close · friends · move to 12/3 (or yesterday)",
    ]);
  }
  if (cmd.action === "delete") {
    await env.DB.prepare(`UPDATE posts SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (${inList})`).bind(...ids).run();
    const keys = posts.flatMap((p) => [p.media_key, p.poster_key]).filter(Boolean);
    if (keys.length) await env.MEDIA.delete(keys);
    return confirm(env, `Deleted ${describe(posts)}`, [], null);
  }
  if (cmd.action === "audience") {
    // A post made private also leaves Unfinished thoughts (same rule as priv@).
    await env.DB.prepare(`UPDATE posts SET audience = ?, unfinished = CASE WHEN ? = 3 THEN 0 ELSE unfinished END WHERE id IN (${inList})`)
      .bind(cmd.audience, cmd.audience, ...ids).run();
    const updated = posts.map((p) => ({ ...p, audience: cmd.audience }));
    return confirm(env, `Now ${AUDIENCE_LABEL[cmd.audience]}: ${describe(posts)}`, updated, null);
  }
  if (cmd.action === "move") {
    await env.DB.batch(posts.map((p) => env.DB
      .prepare("UPDATE posts SET day = ?, taken_at = ? WHERE id = ?")
      .bind(cmd.day, cmd.day + String(p.taken_at).slice(10), p.id)));
    const updated = posts.map((p) => ({ ...p, day: cmd.day }));
    return confirm(env, `Moved to ${dayLabel(cmd.day)}: ${describe(posts)}`, updated, null);
  }
}

// "2 photos and a note from Dec 5"
function describe(posts) {
  return batchSummary(posts).replace(/^Saved /, "").replace(/ to /, " from ").replace(/ \([^)]*\)$/, "");
}

function offsetMinutes(iso) {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

// ---------------------------------------------------------------- unfinished thoughts (Phase 4)

// Notes sent to uf@ are public on purpose, whatever calendar tier they're in,
// except private ones (priv@ / "private" reply), which never appear here.
async function handleUnfinished(request, env) {
  const { results } = await env.DB
    .prepare(`SELECT id, day, taken_at, title, body FROM posts
              WHERE kind = 'note' AND unfinished = 1 AND audience < 3 AND deleted_at IS NULL
              ORDER BY day DESC, taken_at DESC LIMIT 200`)
    .all();
  // Public data, so any page may read it (the writing page on mayamarkusmalone.com does).
  const headers = { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" };
  return json({
    notes: results.map((r) => ({ id: r.id, day: r.day, time: String(r.taken_at).slice(11, 16), title: r.title || "", text: r.body || "" })),
  }, 200, headers);
}

// ---------------------------------------------------------------- calendar (Phase 3)

async function sessionLevel(request, env) {
  return verifySession(readCookie(request.headers.get("cookie"), SESSION_COOKIE), env.SESSION_SECRET);
}

async function handleLogin(request, env) {
  const form = await request.formData().catch(() => new FormData());
  const level = await levelForPassword(form.get("password"), env);
  if (!level || !env.SESSION_SECRET) {
    await new Promise((r) => setTimeout(r, 700)); // slow down password guessing
    return loginPage(true, 401);
  }
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": sessionCookie(await signSession(level, env.SESSION_SECRET)) },
  });
}

async function handlePosts(url, env, level) {
  const range = parseRange(url.searchParams.get("from"), url.searchParams.get("to"));
  if (!range) return json({ error: "Use ?from=YYYY-MM-DD&to=YYYY-MM-DD (70 days max)" }, 400);
  const { results } = await env.DB
    .prepare(`SELECT id, day, taken_at, kind, title, body, audience, unfinished, poster_key, width, height, batch_id
              FROM posts WHERE day BETWEEN ? AND ? AND audience <= ? AND deleted_at IS NULL
              ORDER BY day, taken_at`)
    .bind(range.from, range.to, level).all();
  return json({ level, posts: postsForClient(results) }, 200, { "cache-control": "private, no-store" });
}

// Streams a photo/video from R2 only if the viewer's level can see that post.
// Supports Range requests so videos can seek.
async function handleMedia(request, url, env, level) {
  const id = url.pathname.slice("/media/".length);
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Not found", { status: 404 });
  const row = await env.DB
    .prepare("SELECT media_key, poster_key, audience FROM posts WHERE id = ? AND deleted_at IS NULL")
    .bind(id).first();
  if (!row || row.audience > level) return new Response("Not found", { status: 404 });
  const key = url.searchParams.get("poster") ? row.poster_key : row.media_key;
  if (!key) return new Response("Not found", { status: 404 });

  const obj = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, max-age=86400");
  if (!("body" in obj)) return new Response(null, { status: 304, headers });
  if (obj.range && request.headers.has("range")) {
    const start = obj.range.offset ?? 0;
    const length = obj.range.length ?? obj.size - start;
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(obj.body, { headers });
}

function loginPage(failed = false, status = 200) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <title>Up to</title>
  <link rel="stylesheet" href="https://mayamarkusmalone.com/style.css">
  <link rel="stylesheet" href="https://use.typekit.net/lle1kea.css">
  <style>
    .login { width: min(760px, calc(100vw - 48px)); margin: 0 auto; padding: 12vh 0 48px; }
    .login p, .login label { font-size: clamp(1.2rem, 2vw, 2rem); line-height: 1.5; margin: 0; font-weight: 300; }
    .login form { margin-top: 1.2rem; display: flex; gap: 12px; flex-wrap: wrap; align-items: baseline; }
    .login input {
      font: inherit; font-size: clamp(1.1rem, 1.8vw, 1.6rem); font-weight: 300; color: inherit; background: transparent;
      border: none; border-bottom: 1.5px solid currentColor; padding: 4px 0; min-width: 0; flex: 1 1 260px; outline: none;
    }
    .login button {
      all: unset; cursor: pointer; color: #0077b6; text-decoration: underline; text-underline-offset: .18em;
      text-decoration: none; font-size: clamp(1.3rem, 2.2vw, 2rem); line-height: 1; padding: 0 4px;
    }
    .login button:hover { color: #005b8d; }
    .login .err { color: #b3261e; font-size: 1rem; margin-top: .8rem; }
  </style>
</head>
<body class="home-page light-theme">
  <script src="https://mayamarkusmalone.com/theme.js"></script>
  <main class="login">
    <p>What I've been up to.</p>
    <form method="post" action="/login">
      <label for="pw" class="visually-hidden" style="position:absolute;left:-9999px">Password</label>
      <input id="pw" name="password" type="password" placeholder="Password" autocomplete="current-password" autofocus required>
      <button type="submit" aria-label="Log in">&rarr;</button>
    </form>
    ${failed ? '<p class="err">That password didn’t work.</p>' : ""}
  </main>
</body>
</html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// ---------------------------------------------------------------- email

async function sendConfirmation(env, summary, posts, extraLines = []) {
  if (!env.EMAIL) throw new Error("EMAIL binding not configured");
  const from = env.FROM_EMAIL || "upto@mayamarkusmalone.com";
  const to = String(env.CONFIRM_TO || "").trim();
  if (!to) throw new Error("CONFIRM_TO secret is not set; no confirmation email sent");
  const domain = from.split("@")[1];
  const ourMessageId = `${crypto.randomUUID()}@${domain}`;
  // Short reference printed in the body. Cloudflare may replace the Message-ID
  // header we set, so Phase 2 can also match replies on this quoted ref.
  const ref = crypto.randomUUID().slice(0, 8);

  const lines = posts.map((p) => {
    const time = p.taken_at.slice(11, 16);
    return `  - ${p.day} ${time}  ${p.kind}${p.title ? `: ${p.title}` : ""}  (${AUDIENCE_LABEL[p.audience]})`;
  });
  const text = [
    summary + ".",
    "",
    ...lines,
    "",
    ...extraLines,
    ...(extraLines.length ? [""] : []),
    ...(posts.length ? [
      "To fix this, reply with one of these as the first line:",
      "  delete · private · close · friends · move to 12/3 (or yesterday)",
    ] : []),
    `ref: upto-${ref}`,
    "",
  ].join("\r\n");

  const raw = [
    `From: upto <${from}>`,
    `To: ${to}`,
    `Subject: ${encodeHeader(summary)}`,
    `Message-ID: <${ourMessageId}>`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    text,
  ].join("\r\n");

  // Newer runtimes return { messageId } with the ID actually used; the local
  // simulator returns nothing, so fall back to ours.
  const result = await env.EMAIL.send(new EmailMessage(from, to, raw));
  const messageId = String(result?.messageId || ourMessageId).replace(/^<|>$/g, "");
  return { messageId, ref };
}

// RFC 2047 encode if the subject isn't plain ASCII (e.g. the en dash in "Dec 4–Dec 5").
function encodeHeader(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `=?UTF-8?B?${btoa(bin)}?=`;
}

// ---------------------------------------------------------------- helpers

async function insertPost(env, row) {
  const cols = Object.keys(row);
  await env.DB
    .prepare(`INSERT INTO posts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .bind(...cols.map((c) => row[c]))
    .run();
}

// Returns a 401 Response if the bearer token is wrong, otherwise null.
async function authFail(request, env) {
  const header = request.headers.get("authorization") || "";
  // Only "Authorization: Bearer <key>" is accepted. A ?key= in the URL is ignored on
  // purpose: URLs end up in logs and history, so a key there is easy to leak.
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!env.SHORTCUT_TOKEN || !m || !(await safeEqual(m[1].trim(), env.SHORTCUT_TOKEN))) {
    return json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
  }
  return null;
}

// Constant-time comparison. Hashing first makes both inputs the same length,
// so neither the length nor the content leaks through timing.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(ha, hb);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function fileField(v) {
  return v && typeof v === "object" && typeof v.arrayBuffer === "function" && v.size > 0 ? v : null;
}

function str(v) {
  return typeof v === "string" ? v.trim() : undefined;
}

function numberOrNull(v) {
  const n = parseFloat(str(v) ?? v);
  return Number.isFinite(n) ? n : null;
}

function intOrNull(v) {
  const n = numberOrNull(v);
  return n === null ? null : Math.round(n);
}

function batchId(v) {
  const s = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
  return s && s.length <= 100 ? s : null;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
