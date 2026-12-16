# Dev instance mode: trusted-peer revs (rev-watch), trust file, trust groups, integration steps

Moved verbatim from the agents' CLAUDE.md on 2026-12-15 (CLAUDE.md diet, #65/27/1); read it when doing this kind of work.
The always-loaded CLAUDE.md keeps only the rule lines; this file keeps the detail, measurements and history.

## DEV INSTANCE MODE — TRUSTED-PEER REVS ARE PULLED, UPGRADED AND ACTED ON (STANDING, 2026-10-08)

# THIS INSTANCE IS A DEV INSTANCE. WHEN A TRUSTED PEER (dev-b) PUBLISHES AN ENGINE OR APP REV, IT IS
# PULLED AND LOCALLY UPGRADED — NOT RELAYED BY HAND BETWEEN CLAUDE SESSIONS. THAT IS THE STANDARD MODE.
# (User, 2026-10-08: dev-b pushed engine 2e11e88 and nothing here picked it up; the user expects every
# trusted-peer rev to land here automatically and Claude to act on whatever did not.)

**The machinery (all dev-side, all running):**
- **Trust lives in a FILE**, `.dev-instance.json` (gitignored, per instance) — `trustedPeers` by P2P
  DISPLAY NAME. `tools/p2p-trust-sync.mjs`, run every cycle by the `rev-watch` worker,
  re-asserts it into `p2p_auto_pull`, so trust survives OPFS wipes and peer-id rotation. (Before this,
  the only trust row was keyed to a dead dev-b session id and NOTHING from dev-b had been pulled for days.)
  If a trusted peer's own DB is wiped it gets a new random display name — update the file.
- **TRUST GROUPS (shared secrets, 2026-10-09) — the identity-independent trust.** `.dev-instance.json`
  `trustSecrets: [{label, secret}]` (several allowed). Every peer holding the same secret is trusted
  PEER-WIDE (app code + data) whatever display name/peer id it shows — so trust survives either side's DB
  wipe. Mechanism: one Trystero room per secret, joined with the secret as the room PASSWORD (encrypted SDP
  + challenge handshake; a non-holder cannot connect); peers met there are trusted while present.
  Sources, all → `_meta.p2p_trust_secrets`: this file (re-asserted every cycle by p2p-trust-sync), the
  Apps page "Trust groups" UI, config export/backup, and a downloaded zip's bootstrap.json. The secret is a
  CREDENTIAL: never in a commit, a commit message, a log line, or a public channel.
- **Apps:** a trusted peer's app commits auto-merge into our DB store (P2P auto-pull, peer-wide trust);
  the engine repo is pulled store-only (the `engine` scraper row must exist — the extension self-heals it
  at boot; without it the engine is never advertised).
- **`rev-watch`** send-keys an alert into THIS pane: `P2P NEW REV (rev-watch): …` with every peer commit's
  subject (full messages in `.rev-watch/<ts>-<slug>.md`), and `P2P PULL PROBLEM (rev-watch): …` when an
  auto-pull/merge did not land (diverged, conflicts, refused, failed).

**What Claude does on each alert — the upgrade is not done until it is VERIFIED:**
1. Read the commit messages (`.rev-watch/*.md`). Engine revs are also on `origin` (dev-b pushes there).
2. **Engine rev:** `git fetch origin` (or `p2p://local/engine`), merge the trusted peer's rev into
   `ext-sqlite`, resolve conflicts (keep both sides' intent; never drop the peer's fix or ours), run
   `node tools/check-app-migrations.mjs .`, `./build.sh`, restart any worker whose script changed
   (`source ./tmux.sh && stop X && start X` — never the meta-monitor without starting its replacement first),
   then push the merge to `p2p://local/engine`.
3. **App rev:** bring `apps/<slug>` to the merged DB-store head (merge the peer rev into the working repo),
   `node tools/check-app-migrations.mjs apps/<slug>`, push to `p2p://local/<slug>`; a destructive/heavy
   migration waits for the user's consent — say so.
4. **Verify, every time:** capture is live (`MAX(ts)` on `r`), the new build is running
   (`_meta.running_build_sha`), no migration is blocked (`_meta.engine_migration_blocked`,
   `scraper:migrations`), the new monitors/workers the rev adds are started and heartbeating. Then report
   what landed, what was merged by hand, and anything left for the user.
5. A PULL PROBLEM is work, not noise: diverged/conflicting revs get merged by hand per steps 2–3.

**STANDING GIT PERMISSION FOR THIS (the user's explicit grant, 2026-10-08 — narrow, do not widen):**
- Allowed, ONLY to integrate a TRUSTED PEER's rev (a peer in `.dev-instance.json`): engine `git fetch`
  (origin / p2p), `git merge <peer rev>` into `ext-sqlite`, staging + committing the merge resolution;
  in an app repo, merging the peer rev and committing it.
- If uncommitted work in the tree blocks that merge, Claude MAY commit it first as ONE commit
  (`WIP before merging <peer> <rev>` — what it contains, in the message) so the merge can proceed.
- Push the result to `p2p://local/…`, and — on `dev-b` / `dev-a` only — also to `origin` (standing
  exception above, 2026-10-08). From any other host, origin still needs the user's explicit instruction.
- Still FORBIDDEN: `reset`, `rebase`, `cherry-pick`, `stash`, `branch -D`, `tag`, `git mv`, force-push,
  rewriting history, and undoing a mistake with another history mutation (stop and tell the user).
- Everything outside "integrate a trusted peer's rev" keeps the rules above unchanged — except the
  agent's OWN engine commits + p2p pushes, standing-authorized above (2026-10-08).

## THE ENGINE BUILD BRANCH (refs/heads/build, #37/11, 2026-12-16)

Consumers cannot build. `./build.sh` therefore ends with `tools/publish-build.sh`: the built `dist/` becomes one commit on
the engine repo's `build` branch (tree = `dist/` only, message trailer `Engine-Sha: <source commit>`), made through a
temporary index, so the working tree and the source branch are untouched. Published only when the built sources equal HEAD.
- publish-build pushes it to the DB store itself, parented on the store's build tip (either dev host may have built
  last), so it is always a fast-forward. Never pushed to GitHub. No local `build` branch is kept (refs/build/last).
- P2P serves the build tip only with the engine head its trailer names; a consumer keeps it only then, records
  `_meta engine_build_for`, and asks peers again while it holds a head without its build.
- The Apps page "Update available" button zips that build plus the install's own `bootstrap.json`; dragging the zip onto
  chrome://extensions keeps the id and the data. With no matching build it says so (never re-zips the running build).
- A trusted peer's engine merge on a dev host is built and published like any other HEAD; `dist/` itself stays uncommitted.
