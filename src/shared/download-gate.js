// download-gate.js — PURE rules for when a peer's whole-table (or open-tail) seed may be downloaded (board #393/9).
// p2p-node.js computeDownloadQueue keeps the attempts per table:flavor and asks here. Closed ranges and deltas have their
// own clock, by infohash (range-download.js).
//
// 1. A SMALL FILE NEVER HOLDS BACK A BIG ONE. The wait was one time per table:flavor, so an 8,716-row top-up offered in
//    place of the whole table (12-24) made the 294,283-row copy wait another 2 h. An attempt now counts only against
//    seeds of its own size: at most SCALE times its rows.
// 2. THE WAIT KNOWS ITS FILE AFTER A RESTART. A new seed waits 20 min, not 2 h, but which seed was last was kept in memory.
// 3. A SMALL GAP CLOSES BY ITSELF. Under minDiffRows (200) missing rows a big seed was never pulled: 49 images stayed
//    missing for 3 days until the limit was lowered by hand. Any missing row now pulls it once the last pull of that
//    size is GAP_CLOSE_MS old (a day; three for a file over 256 MB). A pull that landed nothing waits a week.
// 4. A PULL THAT BROKE OFF IS NOT A PULL. The 72 h pull of 12-25 stalled at 4.9 %, its pieces were kept, and rule 3 then
//    counted it as the last pull: three more days for 56 rows. An unfinished one is taken up again (mustWait paces it),
//    at most BROKEN_TRIES times in a row, so a seed that never completes can't be fetched forever.
//    Past that, a newer file of the same table gets one try a day: the fault may have been in the old one or its sender
//    (12-26: ten tries used up on a sender since fixed, and its new file would have waited three days).
const HOUR = 3600_000;
export const GATE = Object.freeze({
  SCALE: 4, KEEP: 6, BROKEN_TRIES: 10,
  SMALL_ROWS: 200_000, SMALL_BYTES: 32e6, BIG_BYTES: 256 * 1024 * 1024,
  GAP_CLOSE_MS: 24 * HOUR, GAP_CLOSE_BIG_MS: 72 * HOUR, GAP_FRUITLESS_MS: 7 * 24 * HOUR,
});

/** Newest attempt that counts against a seed of `rows` rows; one with unknown rows counts against every size. */
export function lastComparable(attempts, rows) {
  let best = null;
  for (const a of attempts || []) {
    if (a.rows > 0 && Number(rows) > a.rows * GATE.SCALE) continue;
    if (!best || a.ms > best.ms) best = a;
  }
  return best;
}

/** Record a dispatch. Keeps the newest attempt of each size class, so many small ones never push out the last big one. */
export function noteAttempt(attempts, { ms, rows, ih }) {
  const cls = (r) => (r > 0 ? Math.floor(Math.log(r) / Math.log(GATE.SCALE)) : -1);
  const a = { ms, rows: Number(rows) || 0, ih: ih || null };
  const prev = (attempts || []).find((x) => cls(x.rows) === cls(a.rows));
  if (prev?.ih && !prev.done) a.tries = (prev.tries || 1) + 1;   // tries in a row that did not finish, this one included
  return [a, ...(attempts || []).filter((x) => cls(x.rows) !== cls(a.rows))].sort((x, y) => y.ms - x.ms).slice(0, GATE.KEEP);
}

/** Record how a data pull ended: done = it finished, landed = rows it added. */
export function noteOutcome(attempts, ih, { landed = null } = {}) {
  return (attempts || []).map((a) => (ih && a.ih === ih ? { ...a, done: true, ...(landed == null ? {} : { landed }) } : a));
}

/** Must this seed still wait? retry = its last try failed on the way or its pieces are on disk: the short interval. */
export function mustWait({ attempts, seed, nowMs, intervalMs, newSeedMs, retryMs, retry = false }) {
  const last = lastComparable(attempts, seed.rows);
  if (!last) return false;
  const newSeed = !!(last.done && last.ih && seed.ih && last.ih !== seed.ih);
  return nowMs - last.ms < Math.min(intervalMs, retry ? retryMs : newSeed ? newSeedMs : intervalMs);
}

/** Missing rows that justify pulling this data seed. */
export function minDiffFor({ attempts, seed, nowMs, minDiffRows }) {
  const rows = Number(seed.rows) || 0, size = Number(seed.size) || 0;
  if (rows > 0 && rows <= GATE.SMALL_ROWS && !(size > GATE.SMALL_BYTES)) return 1;
  const last = lastComparable(attempts, rows);
  const wait = last?.landed === 0 ? GATE.GAP_FRUITLESS_MS : size > GATE.BIG_BYTES ? GATE.GAP_CLOSE_BIG_MS : GATE.GAP_CLOSE_MS;
  if (!last || nowMs - last.ms >= wait) return 1;
  if (last.ih && !last.done && (last.tries || 1) < GATE.BROKEN_TRIES) return 1;   // broke off (rule 4)
  if (last.ih && !last.done && seed.ih && seed.ih !== last.ih && nowMs - last.ms >= GATE.GAP_CLOSE_MS) return 1;   // another file (rule 4)
  return rows > 0 ? Math.min(minDiffRows, Math.ceil(rows / 4)) : minDiffRows;
}

/** Read the stored attempts; falls back to the old one-time-per-table record (size unknown: counts against every size). */
export function parseAttempts(json, legacyJson) {
  const out = new Map();
  try { for (const [k, ms] of Object.entries(JSON.parse(legacyJson || '{}'))) if (Number(ms) > 0) out.set(k, [{ ms: Number(ms), rows: 0, ih: null }]); } catch {}
  try { for (const [k, v] of Object.entries(JSON.parse(json || '{}'))) if (Array.isArray(v)) out.set(k, v.filter((a) => a && Number(a.ms) > 0)); } catch {}
  return out;
}
