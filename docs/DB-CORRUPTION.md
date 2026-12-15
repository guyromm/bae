# A corrupt database that still holds data: stop, preserve, report, wait

Moved verbatim from the agents' CLAUDE.md on 2026-12-15 (CLAUDE.md diet, #65/27/1); read it when doing this kind of work.
The always-loaded CLAUDE.md keeps only the rule lines; this file keeps the detail, measurements and history.

## DATABASE CORRUPTION — ABSOLUTE RULE — NO EXCEPTIONS

# NEVER DELETE, WIPE, DROP, OR DESTROY THE DATABASE TO "FIX" CORRUPTION.
# NEVER `rm -rf` ANYTHING UNDER THE CHROME PROFILE'S `File System/` PATH.
# NEVER DELETE OPFS DIRECTORIES OR INDEXEDDB STORES.
# NEVER PERFORM ANY IRREVERSIBLE DATA OPERATION WITHOUT EXPLICIT USER APPROVAL.

**SCOPED EXCEPTION (user-approved 2026-10-17): P2P download piece folders.** WebTorrent stores each download's
pieces in a top-level OPFS folder named `<table>.<ids|data>.jsonl.zst - <8 hex>`. These are disposable download
caches, NOT database data. The extension's own code (src/offscreen/p2p-node.js `pruneDownloadPieceStores` +
`destroyStore` on every finished/failed/cancelled download) deletes them — ~100 had leaked (~65G). Only that exact
pattern; `.opfs-sahpool` (the DB), `snap-transfer`, `p2p-seed-cache` and everything else remain under the rule
above, and nobody deletes anything under the profile's `File System/` by hand.

**If the DB worker crashes, the WASM stack overflows, the DB becomes corrupted, or it enters any unrecoverable state:**

1. **STOP. FULL HALT.** Do not attempt to fix it by deleting data or OPFS files.
2. **REPORT TO THE USER** with:
   - The exact query or action that caused the crash/corruption
   - The error message and observed symptoms
   - Whether the DB can still respond to basic queries (e.g. `SELECT 1`)
   - Whether OPFS files are still present on disk
   - Your theory on the root cause
3. **PRESENT RECOVERY OPTIONS** — each with explicit risk assessment:
   - Can the WAL be replayed, truncated, or skipped?
   - Can the DB be opened in read-only mode to extract data?
   - Can OPFS files be copied/backed up before any repair attempt?
   - Can rows be exported via `COPY`, `SELECT INTO`, or JSON dump?
   - What is the blast radius (data loss) of each option?
4. **WAIT FOR THE USER TO DECIDE.** Do not proceed with any option until explicitly approved.
5. **NEVER destroy evidence.** Corrupted OPFS/WAL files contain diagnostic information. Preserve them.

**HISTORICAL — PGlite-era crash triggers.** These date from when the engine was PGlite and DO NOT
apply to the current SQLite engine (`regexp_match`, `jsonb_array_elements` and
`ERRORDATA_STACK_SIZE` are all PostgreSQL). Kept because the LESSON generalises — an unbounded
expansion over a large table can still take the DB down, and the rule against destroying data to
"fix" it is engine-independent:
- Regex shorthand `\d`, `\w`, `\s` in `regexp_match()` — use explicit character classes
- Full-table CROSS JOIN LATERAL jsonb_array_elements() on large tables (>10k rows) — inline with index-friendly predicates (e.g. `r.ts >= watermark`)
- These caused `ERRORDATA_STACK_SIZE exceeded`, which could poison the WAL and persist across restarts

**The SQLite-era equivalent** is the query-discipline rule at the top of this file: an unbounded
`json_each` expansion or a `LIKE '%…%'` scan over `r` will not crash the DB, but it WILL hold the
single connection long enough to kill capture.

**Catastrophic precedent (PGlite era, but the rule is permanent):** In a previous session, PGlite crashed from a `\d` regex. The agent wiped the OPFS directory (`rm -rf .../File System/000/t/`) to "clear corruption," permanently destroying ~77k raw captures and all derived data. This was weeks of irreplaceable collection. The correct action was to stop and report to the user.
