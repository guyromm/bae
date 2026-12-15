# Instagram collection: REST likers, rate ceilings, dead ends, 429 diagnosis

Moved verbatim from the agents' CLAUDE.md on 2026-12-15 (CLAUDE.md diet, #65/27/1); read it when doing this kind of work.
The always-loaded CLAUDE.md keeps only the rule lines; this file keeps the detail, measurements and history.

## IG LIKERS COME FROM A REST CALL — THE GRID IS NOT THE GATE (CORRECTED 2026-08-02)

# **`GET /api/v1/media/<post_pk>/likers/` RETURNS THE LIKER LIST DIRECTLY — NO TILE, NO DIALOG, NO
# PERMALINK.** `post_pk` in `ig_profile_posts_snapshot` IS that media id (verified: shortcode
# a sample shortcode mapped to the numeric media id in a captured URL). This is the primary liker path.

**Headers are mandatory — without them it is HTTP 403, which is why this looked closed for months:**
`credentials:'include'` + `x-csrftoken` (from the `csrftoken` cookie) + `x-ig-app-id: 936619743392459`.
`extractOpName()` already tags the URL as `IGRestMediaLikers`, so responses land in `r` and flow
through the existing view — no new parsing. It is an in-app XHR, NOT the cold `/p/` load IG 429s.

**RATE CEILING IS REAL, AND IT IS ENDPOINT-SPECIFIC.** ~60 fetches/hour got the endpoint redirected
to a checkpoint page (HTTP 200 + ~775KB HTML, `redirected:true`, no `"users"`) while profile loads
stayed 200 and a screenshot showed a normal logged-in session. Pace it to ~4/hour (15-min gap). The
backoff must be a short retry FLOOR that SELF-HEALS (success clears it, refusal re-arms), never a
guessed timer: 1h resumed straight into a refusal and looped; 3h then idled through a RECOVERED
endpoint for 115 minutes of pure lost collection.

**THE "GRID CEILING" WAS OUR OWN IMPATIENCE — THE PREVIOUS VERSION OF THIS SECTION WAS WRONG.**
It asserted the grid renders ~8-10 tiles and "STOPS PAGINATING (docH frozen at ~1837-1895px)". That
claim cost hours of work aimed at the wrong layer. The tile-scroll loop slept a flat 900ms and
treated 3 flat rounds — **2.7 seconds** — as "grid genuinely exhausted", while a SCREENSHOT of the
live tab showed an UNRESOLVED SPINNER with the footer already reached: pagination was IN FLIGHT, not
refused. With a longer wait the grid reached **h2345-h2403** and pagination went from 2/hr to 75/hr.
Do not re-document the grid as a hard ceiling.

**Still genuinely dead ends (each implemented and measured):**
1. **SPA routing** (`history.pushState` + `PopStateEvent`) — Instagram's router tears down and
   re-renders the app, which RE-RUNS the content script and kills the collector mid-function.
   Signature: `tile-scroll:timeout` marks with ZERO `spa-route` marks (the script never survived to
   write one) and a `loaded` mark ~4s later with NO `Page.frameNavigated` at all.
2. **Cold `/p/<code>/` permalink load** — HTTP 429. Profiles keep serving 200 throughout, so this is
   NOT an account block (see the rule below); it is specific to the permalink method.

**Scheduler facts measured on real data — use these, do not re-derive:**
- **Re-visiting a post adds almost nothing.** Posts visited ONCE average 78.8 unique likers; visited
  FIVE times, 79.3. Instagram serves a FIXED SUBSET per post. So `like_count - captured` is a
  PHANTOM for any post already read — only a never-read post has real headroom.
- **"N visits with captured=0" is weak evidence of hopelessness until N≥6.** At 3 visits, 213 of 311
  such posts still went on to yield (68%); it collapses only at 6 (8 of 42 = 19%). A 3-visit cutoff
  excluded 3 of the 8 rendered tiles and drove IG yield to ZERO.
- **The bytext fallback NEVER produces a capture.** Correlated over 6h: `likers:opened` (real
  `a[href*=liked_by]`) 52 opens -> captures; `likers:opened-bytext` 37 opens -> ZERO. Skip those
  posts rather than spending a rate-limited visit on them.

**Diagnosing a stall: check the SNAPSHOT LAG FIRST.** The monitor reads NEW reactors from the
snapshot, which ingests on a 30-min tick — so a healthy collector reports IG=0 whenever captures
land between ticks. Confirm against `r` (raw captures) BEFORE concluding anything is broken:
```sql
SELECT COUNT(*) FROM r WHERE op IN ('IGRestMediaLikers','PolarisPostLikedByListDialogQuery')
  AND ts >= datetime('now','-20 minutes');
```
**Mind the clock and the object names** (both cost real time on 2026-08-02): the DB stores **UTC**
while the shell is IDT — a ~3h offset, so a `-10 minutes` window is not the last ten minutes you
just watched. And `ig_post_likers` is the **VIEW**; the table is `ig_post_likers_snapshot`. Querying
a non-existent name returns 0 rows rather than erroring, which reads exactly like "collection is
dead". Verify an object exists in `sqlite_master` before believing a zero from it.

**A ZERO FROM THE MONITOR IS NOT A ZERO FROM THE PLATFORM.** The monitor once counted only
`PolarisPostLikedByListDialogQuery` and reported `ig_liker_caps=0` + "STALLED — restore NOW" while 20
`IGRestMediaLikers` captures had landed in that very window. When a monitor and `r` disagree, `r`
wins — and then FIX THE MONITOR, because a watchdog blind to the working path manufactures outages.

## IG: COLD `/p/` LOADS 429 — IN-APP TILE CLICKS DO NOT. NEVER "BACK OFF THE PLATFORM" (HARD RULE, 2026-08-01)

# A 429 ON A COLD PERMALINK IS **NOT** A PLATFORM BLOCK. Profiles keep serving HTTP 200 THROUGHOUT.
# The ONLY thing refused is a cold document load of `/p/<shortcode>/`. Clicking a tile in the profile
# grid is CLIENT-SIDE ROUTING and sails through — that is the whole reason the in-app path exists.

# NOTE (2026-08-02): a tile click is no longer the only alternative to a cold permalink. Likers now
# come from `GET /api/v1/media/<post_pk>/likers/`, which needs NO tile and NO post page at all — see
# the REST section above. Reach for that FIRST; the tile path is the fallback, not the primary route.

**What this rule is paying for:** HOURS lost, repeatedly. On seeing a 429 the agent declared IG
"PLATFORM-BLOCKED", armed multi-hour cooldowns (once 4h, once 3h), and stopped collecting — while
profile loads, scrolling, and grid pagination were all working perfectly the entire time. It also
built a monitor check that reports PLATFORM-BLOCKED from low grid-pagination volume, which is a
SYMPTOM of the collector not running, never a cause. Every one of those was a self-inflicted outage.

- **Diagnose with TWO probes, never one.** A cold `/p/` load AND a profile load. If the profile
  returns 200, IG is NOT blocking us — only the permalink method is, and the fix is to stop using it,
  not to stop collecting.
- **`1675004` "Rate limit exceeded" in `r` is usually PAGE FURNITURE.** Measured repeatedly: the
  offenders are `StoriesTrayRectangularQuery`, `PolarisProfileSuggestedUsersWithPreloadableQuery`,
  and even a FACEBOOK op — never our collection ops. ALWAYS group by `op` before concluding anything.
  Our ops (`PolarisProfilePostsQuery`, `...TabContentQuery_connection`, the liker ops) showing ZERO
  rate-limits while the count looks alarming is the normal, healthy case.
- **When the tile is not on screen, the answer is SCROLL THE GRID / SWITCH PROFILE — never fall back
  to a cold permalink.** Measured: 82 cold loads vs 17 in-app clicks in 3 hours, with
  `tile-scroll:timeout` firing exactly 82 times. Every cold fallback is a 429 and a wasted claim.
  There were 2,348 claimable posts on the CURRENT profile and 69 profiles with work available.
- **NEVER arm a throttle hold that stops profile work.** Discovery, grid pagination and scrolling are
  unaffected by the permalink limit; halting them collects nothing and fixes nothing.
