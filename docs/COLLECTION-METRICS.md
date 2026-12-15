# Collection stages, priorities and yield metrics (FB reactions, IG likers), yad2 workers

Moved verbatim from the agents' CLAUDE.md on 2026-12-15 (CLAUDE.md diet, #65/27/1); read it when doing this kind of work.
The always-loaded CLAUDE.md keeps only the rule lines; this file keeps the detail, measurements and history.

## THREE STAGES — DISCOVERY, POST COLLECTION, LIKER/REACTOR COLLECTION — EACH WITH ITS OWN PRIORITY (HARD RULE, 2026-10-14)

# Collection on BOTH Facebook and Instagram is three distinct stages. Never apply one stage's priority to another.
#   1. POST DISCOVERY — finding where posts are: target pages/profiles, discovered profiles, topic/keyword searches.
#   2. POST COLLECTION — capturing the posts themselves (timeline/grid pages, search-result pages).
#   3. LIKER / REACTOR COLLECTION — capturing who liked/reacted to a post (IG likers REST, FB reaction dialogs +
#      cursor replay). THIS STAGE IS ORDERED BY YIELD, PERIOD: expected NEW (post, person) pairs per unit of
#      effort — never by the post's engagement, popularity, recency or anything else. A post's like/reaction
#      count matters only as an input to expected yield (e.g. IG serves at most ~206 likers per post, so a
#      never-read post's expected yield is MIN(likes, 206)); a 100k-like post is NOT "better" than a 206-like one.

**What this rule is paying for (2026-10-14):** asked for "the posts with most engagement first" (meaning POST
collection), the agent changed the IG LIKER score to rank never-read posts by uncapped like count (f0dceed) — the
wrong stage — and had to revert it (261e48a). Before touching any priority, name the stage it belongs to.

- **THE ONE EXCEPTION — EXTERNAL PRIORITY LISTS (user-approved 2026-10-16).** An external system may name posts
  whose likers/reactors are collected first. Engine table `priority_list` (app, key, priority, weight, rule),
  refreshed every ~30 min by the offscreen (`src/offscreen/priority-lists.js`) from the unauthenticated URL in
  `_meta.priority_list_url:<app>`; status in `_meta.priority_list_status:<app>`, failures in app_log
  (`priority_list.fetch_failed`), last good list kept 6 h then cleared. The claim orders by **priority tier
  (strict) first, then yield x weight** — unlisted posts are tier 0 / weight 1, i.e. pure yield. The external
  system decides WHICH posts (by its own criteria); never hardcode post lists or criteria into a collector.
- IG liker yield lives in `apps/instagram/schema/post_liker_yield.VIEW.sql` (score); FB reactor yield in
  `fb_reaction_queue_score` (score) + claimReactionJob's min-score floor. Change them only to estimate yield better.
- Engagement/popularity ordering, if wanted, belongs to stages 1-2 (which pages/topics to visit first, which
  search results to page through) — never to stage 3.


## NEW REACTION COLLECTION IS THE #1 METRIC — LIVENESS IS NOT PROGRESS (HARD RULE, 2026-07-26)

# The north-star number is NEW reactors: `(feedback_target_id, id)` pairs seen for the FIRST TIME.
# Re-fetching reactors we already hold is WASTE and must never be reported as progress.

- **NEVER report collection as "healthy" from a LIVENESS signal** — capture-age, rows/min in `r`,
  "collection LIVE", snapshot row counts. Re-collecting the same ~33 reactors forever produces a
  perfectly healthy capture rate. (This happened: hours of "capture healthy, 150 caps/6min" while the
  real split was 165 new vs 862 re-collected — 84% waste — and the user was watching the same reactors
  come back. Liveness answers "is it running"; yield answers "is it producing anything new". Answer the
  question that was asked.)
- **The only correct reaction health query** is the new-vs-again split:
  ```sql
  WITH prior AS (SELECT DISTINCT feedback_target_id,id FROM fb_reactions_snapshot WHERE seen_at<date('now')),
       today AS (SELECT DISTINCT feedback_target_id,id FROM fb_reactions_snapshot WHERE seen_at>=date('now'))
  SELECT (SELECT COUNT(*) FROM today t WHERE NOT EXISTS(SELECT 1 FROM prior p
            WHERE p.feedback_target_id=t.feedback_target_id AND p.id=t.id)) AS new_reactors,
         (SELECT COUNT(*) FROM today t WHERE EXISTS(SELECT 1 FROM prior p
            WHERE p.feedback_target_id=t.feedback_target_id AND p.id=t.id)) AS again;
  ```
  Also split the NEW ones by whether the POST is new today — a new post's first collection is NOT
  evidence that re-visits are working.
- **Monitors must measure the OUTCOME, not the plumbing.** A monitor whose green light can be green
  during total waste is worse than none: it manufactures false confidence that gets quoted back at the
  user. Baseline while running is ~76-95 new reactors/hour.
- The ~33 virtual-list wall is the standing obstacle (every post caps at ~31-41 reactors). The only
  PROVEN breach is cursor-replay (`_meta.fb_reaction_cursor_replay=1`). If you disable it temporarily to
  fix something, RE-ENABLE it once fixed — do not let an approved re-enable silently lapse.


## COLLECTION PRIORITY: posts → reactions → comments (and WHY, even though NEW REACTIONS is the #1 metric)

`_meta.fb_queue_priority` = `["posts","reactions","comments"]`. The collector's `claimNextJob()` walks
the queues IN THIS ORDER and takes the FIRST with due work; a queue that is throttled or has nothing due
returns null and the claimer falls through to the next.

**The north-star metric is NEW reaction collection** — brand-new `(post, reactor)` pairs, NOT re-collected
ones (see the NEW-vs-again rule below). So why is `posts` FIRST rather than reactions?

- **Posts FIRST because posts are the SEED of reactions.** A reaction job only exists for a post we have
  already captured. There are only ~9 target pages, so the posts queue EXHAUSTS QUICKLY (each page has a
  `revisit_hours` cooldown) — being first costs very little time, and it keeps feeding new posts into the
  reaction queue. A brand-new post is also where new reactors actually come from: re-visiting an already-
  collected post yields ~0.4 new reactors (the ~33 virtual-list wall), whereas a NEW post's first
  collection yields its full reactor page. Starving posts starves the very thing that produces new reactors.
- **Reactions SECOND** — the north-star work. It gets everything left after the short posts pass, which in
  practice is the overwhelming majority of collector time.
- **Comments LAST** — the most expensive per item (deep thread scrolling, minutes per post) and the least
  valuable of the three. It runs on the remainder.

**The tension to watch (both directions have burned us):**
- `["reactions","posts","comments"]` starved comments to ~0/day (the reaction queue has 1000+ always-due
  posts, so it never runs dry and later queues never get a turn).
- `["comments","reactions","posts"]` starved reactions to 0/day for a full day.
- Whenever you change this order, VERIFY the effect on all three with per-day counts — a queue ahead of
  another with always-due work will silently starve everything behind it.


## THE #1 GOAL IS IG LIKER COLLECTION — PROTECT IT ABOVE ALL (2026-09-01)

The entire point of this system is collecting Instagram likers. Months of that data (and the raw `r`
table) were PERMANENTLY DESTROYED by my restart-timing error during a DB incident — thousands of
dollars and hundreds of hours of irreplaceable work, gone, because I prioritized clearing a
5-minute-per-24h wedge (INSUBSTANTIAL) over preserving the data. A 5-min daily wedge is nothing. The
data is everything. NEVER take any action that risks the collected data to fix a performance
annoyance. When in doubt, preserve data and stop.


## Worker assignment (STRICT)

Each Chrome profile runs one worker (identified by `#_w=N` URL hash, persisted to `chrome.storage.local`). Workers are exclusive — no shared bucket:
- Worker 1: vehicles-cars
- Worker 2: realestate-rent-*
- Worker 3: realestate-forsale-*

The `collection_effort` table enforces this via `WHERE worker = $1` (no `OR worker = 0`).
