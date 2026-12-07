// upto — Cloudflare Worker: diary intake API (Phase 1).
//
//   POST /api/upload      photo/video from the iPhone Shortcut
//   POST /api/note        a text note from the Shortcut
//   POST /api/batch-done  end of one Shortcut run → one confirmation email
//
// Everything else is 404 for now. Later phases are stubbed below.

import { EmailMessage } from "cloudflare:email";
import {
  dayFor, parseAudience, parseFlag, splitNote, batchSummary,
  extFor, mediaKey, AUDIENCE_LABEL,
} from "./logic.js";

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

        // TODO Phase 3: GET / → calendar front end (static page served by this Worker).
        // TODO Phase 3: POST /login → one of 3 passwords → signed cookie with audience level.
        // TODO Phase 3: GET /api/posts?from=YYYY-MM-DD&to=YYYY-MM-DD → posts visible at the cookie's level.
        // TODO Phase 3: GET /media/<key> → stream from R2 after checking the post's audience.
        default:
          return json({ error: "Not found" }, 404);
      }
    } catch (err) {
      console.error(err);
      return json({ error: "Server error", detail: String(err?.message || err) }, 500);
    }
  },

  // TODO Phase 2: email intake. Cloudflare Email Routing sends mail for
  // friends@ / close@ / priv@ / uf@ here. Plan:
  //   1. Gate (both required, else silently drop: no reply, no bounce, so
  //      spammers learn nothing; just `return` without message.setReject):
  //        - isAllowedSender(message.headers.get("from"), env.ALLOWED_SENDERS)
  //        - authPassesFor(<all Authentication-Results headers>, from): SPF or
  //          DKIM must pass for the From domain, so a spoofed From can't post.
  //          Cloudflare Email Routing adds Authentication-Results on arrival.
  //   2. audienceFromAddresses(all To/Cc) decides audience + unfinished.
  //   3. If In-Reply-To matches confirmations.message_id (or the quoted
  //      "ref: upto-xxxxxxxx" matches confirmations.ref) → edit those posts.
  //   4. Otherwise insert a 'note' post (source='email'), day from the Date header.
  //   Fail closed: if the ALLOWED_SENDERS secret is missing or empty, drop
  //   everything and log console.error("ALLOWED_SENDERS secret is not set; rejecting all email").
  // async email(message, env, ctx) {
  //   const allowed = parseAllowedSenders(env.ALLOWED_SENDERS);
  //   if (!allowed.length) { console.error("ALLOWED_SENDERS secret is not set; rejecting all email"); return; }
  //   const from = message.headers.get("from");
  //   const authResults = [...message.headers].filter(([k]) => k === "authentication-results").map(([, v]) => v);
  //   if (!isAllowedSender(from, allowed) || !authPassesFor(authResults, from)) return; // drop silently
  //   ...
  // },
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

  const kind = video ? "video" : "photo";
  const file = video || photo;
  const duration = numberOrNull(form.get("duration"));

  if (kind === "video" && duration !== null && duration > MAX_VIDEO_SECONDS + DURATION_GRACE) {
    return json({
      error: `Video is ${Math.round(duration)} seconds long; the limit is ${MAX_VIDEO_SECONDS} seconds. Trim it and try again.`,
    }, 400);
  }

  const when = dayFor(str(form.get("taken_at")), { fallbackTz: env.TZ_DEFAULT });
  const id = crypto.randomUUID();
  const ext = extFor(file.name, file.type, kind);
  const key = mediaKey(when.day, id, ext);

  await env.MEDIA.put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type || (kind === "video" ? "video/mp4" : "image/jpeg") },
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
  const kind = ctype.startsWith("video/") || q.get("kind") === "video" ? "video" : "photo";
  const duration = numberOrNull(q.get("duration"));
  if (kind === "video" && duration !== null && duration > MAX_VIDEO_SECONDS + DURATION_GRACE) {
    return json({ error: `Video is ${Math.round(duration)} seconds long; the limit is ${MAX_VIDEO_SECONDS} seconds. Trim it and try again.` }, 400);
  }
  const when = dayFor(q.get("taken_at"), { fallbackTz: env.TZ_DEFAULT });
  const id = crypto.randomUUID();
  const contentType = ctype.startsWith("application/octet-stream") ? (kind === "video" ? "video/mp4" : "image/jpeg") : ctype.split(";")[0];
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
    .prepare(`SELECT id, kind, day, audience, title, taken_at FROM posts
              WHERE batch_id = ? AND deleted_at IS NULL ORDER BY rowid`)
    .bind(batch).all();
  if (!posts.length) return json({ error: "No posts in that batch" }, 404);

  const summary = batchSummary(posts);
  let emailed = false;
  let emailError = null;
  try {
    const { messageId, ref } = await sendConfirmation(env, summary, posts);
    await env.DB.batch(posts.map((p) =>
      env.DB.prepare("INSERT OR IGNORE INTO confirmations (message_id, ref, post_id, batch_id) VALUES (?, ?, ?, ?)")
        .bind(messageId, ref, p.id, batch)));
    emailed = true;
  } catch (err) {
    console.error("confirmation email failed:", err);
    emailError = String(err?.message || err);
  }
  return json({ ok: true, summary, count: posts.length, emailed, ...(emailError && { emailError }) });
}

// ---------------------------------------------------------------- email

async function sendConfirmation(env, summary, posts) {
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
    "Reply to this email to fix anything (coming soon).",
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
  // The key can come as "Authorization: Bearer <key>" or as ?key=<key> in the URL
  // (simpler to set up in the Shortcut: no Headers section needed).
  const queryKey = new URL(request.url).searchParams.get("key");
  const m = /^Bearer\s+(.+)$/i.exec(header) || (queryKey ? [null, queryKey] : null);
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
