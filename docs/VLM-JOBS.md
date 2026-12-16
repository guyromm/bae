# Model jobs (VLM/LLM): never fabricate a result, small-model prompt rules, IG CDN expiry

Moved verbatim from the agents' CLAUDE.md on 2026-12-15 (CLAUDE.md diet, #65/27/1); read it when doing this kind of work.
The always-loaded CLAUDE.md keeps only the rule lines; this file keeps the detail, measurements and history.

## SMALL-MODEL PROMPT RULES (the maintainer, board #6600, 2026-12-02 — "lessons drawn with blood")

# Any prompt to a small/local model (Qwen, Gemma, anything on the local model host or llama.cpp — e.g. the IG `vlm` compute job):
# 1. NO PARROTING: never put a possible answer in the prompt — no example values, no "e.g."/"such as", no filled-in
#    example line, no sample output. Describe in words; show a format only with "..." placeholders. (an earlier
#    tagging prompt's "city=Tel Aviv" example line put Tel Aviv on 3,248 posts that never named it.)
# 2. ONE simple question per request, answered in plain text — no JSON, no several fields/items in one request.
# 3. ALWAYS CACHE: the fixed part (instructions, then the item) first, byte-identical across requests, in a message
#    before the question, `cache_prompt: true`; ask one item's questions back to back; check `timings.cache_n`
#    covers the fixed part before any run.
# 4. Read every prompt against 1-3 before it goes live; mention fixes in the next review.
# AUDIT 2026-12-02: the engine Assistant system prompt had an example data type (fixed by dev-b, 4995b1d). The IG `tags_v1` prompt (apps/instagram/compute/index.js) has no example values (rule 1 ok) but
# asks for 3-8 tags in one request and sends no cache_prompt (rules 2-3). The job has been idle since 11-20 (no
# endpoint); rework it before it is ever turned back on.


## NEVER FABRICATE A MODEL RESULT — MISSING INPUTS MEAN AN ERROR, NOT A GUESS (HARD RULE)

# IF THE INPUTS A CLASSIFICATION IS SUPPOSED TO BE BASED ON CANNOT BE OBTAINED, THE JOB MUST WRITE
# AN ERROR (or discard the item) AND MAKE NO INFERENCE CALL. NEVER emit a result derived from
# whatever happened to be available.

Applies to every model/LLM/VLM job in this repo (post tagging, captioning, face work, any future
classifier) — and to any analysis that claims to be "about" something it could not actually read.
The unit of work is **(item, prompt)**: the same item will be asked DIFFERENT questions over time,
and each question's answer is its own row.

- **A post whose images cannot be fetched MUST NOT PRODUCE A VLM RESULT.** Not a caption-only tag,
  not a partial-image tag, not a "best effort" one. An error row or a discard is REQUIRED.
- **ALL of an item's inputs must be supplied to the model — however many there are.** MOST IG posts
  are a single picture (measured: 921 of ~1,270 posts have exactly 1 distinct image), but carousels
  carry up to 8-10 (`post_images_snapshot`, one row per image, `(shortcode, img_idx)`; idx 0 = cover,
  1..N = children). Whatever the count, EVERY image for that post goes in, in ONE call — the
  OpenAI-compatible API takes an ARRAY of image parts (verified: 2 images, 691 prompt tokens, one
  coherent answer over both). Classifying a carousel from its cover alone discards real evidence.
- **THE UNIT OF WORK IS (ITEM, PROMPT) — NOT THE ITEM ALONE.** We will ask MORE questions about the
  same post over time (tags today; sentiment, venue, people-count, brand-safety later). So the result
  table's identity is `(shortcode, prompt_key)` and every row records WHICH prompt/version produced
  it. Keying on the post alone would force a second question to either overwrite the first or be
  unaskable, and would make it impossible to tell which question an answer belongs to. Store the
  prompt text (or a content hash of it) alongside the key so re-wording a prompt yields a NEW row
  rather than silently changing the meaning of old ones.
- **ALL-OR-NOTHING per (item, prompt):** fetch every input first; if ANY fetch fails (403/timeout/
  short body), record the failure for that (item, prompt) and DO NOT call the model.
- **Dedupe inputs before sending.** IG's cover (idx 0) is frequently byte-identical to child idx 1
  (verified by md5), so send DISTINCT urls — otherwise the model is shown the same picture twice and
  paid for twice.

**Why this rule exists:** a fabricated tag is INDISTINGUISHABLE from a real one downstream. A gap is
visible and re-runnable; a plausible-but-unfounded label is permanent and poisons everything built on
it. This is the same principle as the source-of-truth rule above and
"liveness is not yield" below — never report an output the evidence does not support.

**IG CDN EXPIRY — MEASURED 2026-08-02, do not re-derive.** Signed urls carry `oe=<hex unix ts>`:
- TTL from OUR CAPTURE is **~104-108h (~4.4 days)**, tightly clustered (n=120: p25 105, median 106,
  p75 107). The clock starts at capture, NOT at fetch.
- Fetch needs no auth/cookies (HTTP 200, ~450KB JPEG, ~49ms). **Expired = HTTP 403, 21 bytes** — a
  hard failure with no grace period.
- Recovery for an expired image is RE-CAPTURE (the post is still discoverable and a fresh capture
  mints new urls), NEVER a retry of the dead url.
- Therefore: treat `seen_at < now-104h` as unfetchable BEFORE trying, and process newest-first.
