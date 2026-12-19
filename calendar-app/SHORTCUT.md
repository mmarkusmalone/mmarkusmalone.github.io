# "Add to diary" iOS Shortcut

This Shortcut sends photos and short videos from the share sheet to upto, plus an
optional note, then sends one confirmation email for the whole batch.

You need:

- **Server URL:** `https://upto.mayamarkusmalone.com` (until it's deployed, use your
  Mac's `http://<mac-ip>:8787` while `wrangler dev --ip 0.0.0.0` runs)
- **Token:** the `SHORTCUT_TOKEN` you set with `npx wrangler secret put SHORTCUT_TOKEN`

## Simple setup (recommended)

On iPhone, Form fields hide whether they're Text or File. The server accepts a
simpler shape that avoids them:

- **Key in a header:** in every **Get Contents of URL** step, open **Headers** and add
  `Authorization` = `Bearer ` followed by the `Token` variable. Headers are separate
  from the request body, so this works with every body type below.
- **Photo/video as the whole body:** in the upload step set **Request Body: File**
  and pick the file (Resized Image, or Encoded Media for videos). Everything else
  goes in the URL:

  `Base`/api/upload?audience=`Menu Result`&taken_at=`taken_iso`&batch=`Formatted Date`

  For videos add `&kind=video&duration=`*Duration*. (No poster frame in this mode.)
- **Note:** `Base`/api/note, Request Body JSON with `text` (or `note`),
  `audience`, `written_at`, `batch`.
- **Batch done:** `Base`/api/batch-done, JSON `batch`.

### If videos show up as still photos

That means the Shortcut turned the clip into a JPEG before sending it. A
**Convert Image** or **Resize Image** step given a video hands back one still
frame, and the server only ever sees a photo. (This is what happened to the
Dec 13 clips: they arrived as 16:9 JPEGs.)

The video must never pass through an image action:

1. Make the video check its own **If**, before any image step. The most
   reliable check is **Get Details of Media** → *Duration* of `Repeat Item`, then
   **If** *Duration* *has any value*. Photos have no duration.
2. In that branch, upload **Encode Media** (Size 1920×1080) of `Repeat Item`
   as the body. Never use Convert Image or Resize Image here. Add
   `&kind=video&duration=`*Duration* to the URL.
3. Put **Convert Image** and **Resize Image** only in the *Otherwise* (photo) branch.

The server now reads the file's own bytes to tell a clip from a photo, so the
`kind` and the Content-Type no longer have to be right. But it can't bring
back a clip that was already turned into a still on the phone. Keep clips at
1080p: Cloudflare rejects uploads over 100 MB, and a 30-second 4K clip can
be bigger than that.

Headers can disappear when you edit a step, so check them after changes. If a
request returns 401, the header is the first thing to look at.

**The key must be in the header.** A `?key=<Token>` in the URL is ignored and the
request gets a 401: URLs end up in logs and history, so a key there is easy to leak.

The multipart version described below still works too.

Shortcuts' action names change a little between iOS versions. The names below
match iOS 18 and later. Search the action list for the name in **bold**.

---

## 1. Create the Shortcut and turn on the share sheet

1. Open **Shortcuts** → **+** → rename the Shortcut to **Add to diary**.
2. Tap the **ⓘ** (details) button → turn on **Show in Share Sheet**.
3. At the top, the first block now reads *Receive **Any** input from **Share Sheet***.
   Tap **Any** and select only **Images** and **Media**.
4. Tap *If there's no input* → **Stop and Respond**.

## 2. Set up the batch (asked once per run)

5. **Text**: paste your token. Rename the variable to `Token` (long-press the
   action → Rename, or use **Set Variable** `Token` right after).
6. **Text**: `https://upto.mayamarkusmalone.com` → **Set Variable** `Base`.
7. **Current Date** → **Format Date**: Custom, format `yyyyMMddHHmmss` →
   **Set Variable** `Batch`. This groups every item in this run into one email.
8. **Choose from Menu**, prompt "Who can see these?", with three options:
   - **Friends & family** → inside it: **Text** `friends`
   - **Close friends** → **Text** `close`
   - **Just me** → **Text** `private`

   After the menu, add **Set Variable** `Audience` (it takes the menu's result).
9. **Ask for Input**: Text, prompt "Add a note? (optional)", allow empty →
   **Set Variable** `Note`.

## 3. Loop over the shared items

10. **Repeat with Each** item in **Shortcut Input**.

Inside the loop:

11. **Get Type of** `Repeat Item` (or **Get Details of Files** → *File Extension*)
    then **If** *Type* *is* *Video* (for older iOS: **If** `Repeat Item` *has any value* for
    **Get Details of Media → Duration**). Build the two branches below.

### Photos (the *Otherwise* branch)

12. **Get Details of Images** → *Date Taken* of `Repeat Item` → **Set Variable** `Taken`.
13. **If** `Taken` *does not have any value* → **Current Date** → **Set Variable** `Taken`. **End If**.
14. **Format Date** `Taken` → Date Format **ISO 8601**, *Include ISO 8601 Time* **on**
    → **Set Variable** `TakenISO`. (This gives `2026-12-05T14:03:22-05:00`.)
15. **Convert Image** `Repeat Item` to **JPEG**, Quality ~0.9,
    **Preserve Metadata OFF**. This strips GPS and other EXIF data.
16. *(Optional)* **Resize Image** → Width `2400`, Height *Auto*. Phones only, not
    needed for the server.
17. **Get Details of Images** → *Width* → **Set Variable** `W`; again for *Height* → `H`.
18. **Get Contents of URL**:
    - URL: `Base`/api/upload
    - Method: **POST**
    - Headers: `Authorization` = `Bearer ` + `Token`
    - Request Body: **Form**
      - `photo` (File) = converted/resized image
      - `taken_at` (Text) = `TakenISO`
      - `audience` (Text) = `Audience`
      - `batch` (Text) = `Batch`
      - `width` (Text) = `W`, `height` (Text) = `H`

### Videos (the *If* branch)

19. **Get Details of Media** → *Duration* of `Repeat Item` → **Set Variable** `Dur`.
20. **If** `Dur` *is greater than* `30`:
    - **Show Notification** "Skipped a video longer than 30 seconds"
    - **Continue to next item** isn't an action, so wrap the rest of this branch in the
      *Otherwise* of this If.
21. *Otherwise*:
    - **Get Details of Media** → *Creation Date* → Format Date **ISO 8601** (with
      time) → `TakenISO` (fall back to **Current Date** like step 13).
    - **Encode Media** `Repeat Item` → Size **1920×1080**, *Preserve Transparency* off.
    - **Get Frame from Video** (or **Get Images from Input**/**Make Thumbnail**) at 0s
      → **Convert Image** to **JPEG**, Preserve Metadata **OFF** → `Poster`.
    - **Get Contents of URL** → `Base`/api/upload, POST, same `Authorization` header, Form:
      - `video` (File) = encoded media
      - `poster` (File) = `Poster`
      - `duration` (Text) = `Dur`
      - `taken_at`, `audience`, `batch` as for photos
22. **End If** (both Ifs) → **End Repeat**.

## 4. After the loop

23. **If** `Note` *has any value*:
    - **Current Date** → Format Date **ISO 8601** with time → `NowISO`
    - **Get Contents of URL** → `Base`/api/note, POST, same header, Request Body **JSON**:
      - `text` (Text) = `Note`
      - `audience` (Text) = `Audience`
      - `written_at` (Text) = `NowISO`
      - `batch` (Text) = `Batch`
      - `unfinished` (Boolean) = false
24. **End If**.
25. **Get Contents of URL** → `Base`/api/batch-done, POST, same header, JSON body:
    `batch` = `Batch`. This sends one confirmation email for the run.
26. **Get Dictionary Value** `summary` from the result → **Show Notification**
    with that text (for example "Saved 3 photos to Dec 5 (friends)").

## Notes

- The server works out the diary day itself: anything taken before 5am counts as
  the previous day. Send the real time; don't adjust it.
- If a photo has no date, leave out `taken_at`. The server uses "now" in
  `TZ_DEFAULT`.
- A failed upload returns JSON with an `error` message. To see it while testing,
  add **Show Result** after each **Get Contents of URL**.
- Videos over 30 seconds are skipped on the phone (step 20). The server also
  rejects them with a 400 as a backstop, allowing half a second of rounding.
