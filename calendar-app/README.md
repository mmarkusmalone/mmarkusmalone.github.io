# upto

Private photo + notes diary at `upto.mayamarkusmalone.com`. It's a single
Cloudflare Worker with D1 (posts), R2 (photos/videos) and `send_email`
(confirmation emails).

**Phase 1 (this folder):** intake API for the iPhone Shortcut.

| Route | What it does |
|---|---|
| `POST /api/upload` | multipart: `photo` or `video` file, optional `poster`, `taken_at`, `audience`, `width`, `height`, `duration`, `batch`, `caption` |
| `POST /api/note` | JSON: `text`, `audience`, `unfinished`, `written_at`, `batch` |
| `POST /api/batch-done` | JSON or form: `batch`. Sends one confirmation email for that batch |

All three need `Authorization: Bearer <SHORTCUT_TOKEN>`. Every other route returns 404
for now. Later phases (email intake, login, reading posts, the calendar page) are
TODO stubs in `src/index.js`.

Rules:

- **Day:** read from the timestamp's own offset. Anything before 05:00 local
  belongs to the previous day. With no timestamp, "now" in `TZ_DEFAULT` is used.
- **Audience:** `friends` (1, default) < `close` (2) < `private` (3).
- **Notes:** the first line becomes the title only if a blank line follows it.
- **Videos:** 30 seconds max. The phone shrinks them to 1080p.
- New posts are always added; they never replace existing ones.

Files: [`src/logic.js`](src/logic.js) (pure rules, unit-tested),
[`src/index.js`](src/index.js) (Worker), [`schema.sql`](schema.sql),
[`wrangler.toml`](wrangler.toml), [`SHORTCUT.md`](SHORTCUT.md) (iPhone side).

## Local development

No Cloudflare account is needed for any of this. `wrangler dev` simulates D1, R2
and email on your Mac under `.wrangler/` (gitignored).

```bash
cd calendar-app
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

Apply the schema to the local D1:

```bash
npx wrangler d1 execute upto --local --file=schema.sql
```

```bash
npx wrangler dev
```

To reach it from your phone on the same Wi-Fi, run `npx wrangler dev --ip 0.0.0.0`
and use `http://<mac-ip>:8787`.

Unit tests (no dependencies):

```bash
node --test test
```

### curl examples

The token here is the one in `.dev.vars`.

Upload a photo taken at 2:30am. It lands on the previous day:

```bash
curl -H "Authorization: Bearer dev-token-change-me" \
  -F photo=@../images/writing/asia/japan/DSCF0478.jpg \
  -F taken_at=2026-12-06T02:30:00-05:00 -F audience=close -F batch=test1 \
  http://localhost:8787/api/upload
# → {"id":"…","day":"2026-12-05","hour":2,"kind":"photo","audience":"close friends"}
```

Upload a video with a poster frame:

```bash
curl -H "Authorization: Bearer dev-token-change-me" \
  -F video=@clip.mp4 -F poster=@poster.jpg -F duration=12.4 -F batch=test1 \
  http://localhost:8787/api/upload
```

Add a note:

```bash
curl -H "Authorization: Bearer dev-token-change-me" -H "content-type: application/json" \
  -d '{"text":"Ramen night\n\nBest broth of the trip.","audience":"close","written_at":"2026-12-05T21:45:00-05:00","batch":"test1"}' \
  http://localhost:8787/api/note
```

Finish the batch and send the confirmation email:

```bash
curl -H "Authorization: Bearer dev-token-change-me" -H "content-type: application/json" \
  -d '{"batch":"test1"}' http://localhost:8787/api/batch-done
# → {"ok":true,"summary":"Saved 1 photo and a note to Dec 5 (close friends)","count":2,"emailed":true}
```

Locally the email isn't sent. Wrangler writes it to a `.eml` file and prints the path.

Look at what's stored:

```bash
npx wrangler d1 execute upto --local --command "SELECT day, taken_at, kind, title, audience, media_key FROM posts"
```

## Going live (once the Cloudflare account and DNS are ready)

1. `npx wrangler login`
2. `npx wrangler d1 create upto` → paste the `database_id` into `wrangler.toml`.
3. `npx wrangler r2 bucket create upto-media`
4. `npx wrangler d1 execute upto --remote --file=schema.sql`
5. Email Routing: enable it for mayamarkusmalone.com and verify your own address as a
   destination. Put that address in `OWNER_EMAIL` and in `[[send_email]] destination_address`.
6. Generate a long random token and store it as a secret. Don't put it in any file:
   `openssl rand -base64 32`, then `npx wrangler secret put SHORTCUT_TOKEN`.
7. Uncomment the `routes` custom-domain block in `wrangler.toml`.
8. `npx wrangler deploy`

## Limits to know

- The Worker reads each upload fully into memory, and requests are capped at 100 MB
  on the Free/Pro plans. A 30-second 1080p clip is about 30–60 MB, so it fits.
- Cloudflare may replace the `Message-ID` we set on confirmation emails. We store the
  ID that `send()` returns. As a fallback, each email body also carries a
  `ref: upto-xxxxxxxx` line, saved in `confirmations.ref`. Phase 2 reply-to-edit can
  match on either.
