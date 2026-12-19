// p2p-backoff.js — ONE RETRY CLOCK FOR EVERY P2P RETRY PATH (#1102 item 4, 12-19).
//
// Why: each retry path in the P2P node had its own doubling clock (auto-pull, a seed that sends no data, room rejoins),
// none had jitter, and the auto-pull one never reset after a success, so one old failure made the next one wait longer.
// Without jitter, two hosts that failed together retry together, and N failures that started in the same second
// (every app of one peer, every seed of one table) come back in the same second: the burst that filled the DB queue on
// 12-16. This keeps, per key (a peer identity plus what was tried), a failure count and the time it may be tried again:
// base * 2^(n-1), capped at max, each wait spread by +-jitter so retries drift apart. A success clears the key.
// Pure logic, no timers; tests in tools/test-p2p-backoff.mjs.

/**
 * @param {{ baseMs: number, maxMs: number, jitter?: number }} opts  jitter: fraction of the wait (0.2 = +-20%)
 * @param {() => number} [clock]
 * @param {() => number} [rand]  in [0, 1)
 */
export function createBackoff({ baseMs, maxMs, jitter = 0.2 }, clock = Date.now, rand = Math.random) {
  const m = new Map();   // key -> { n, until }
  const spread = (ms) => Math.max(0, Math.round(ms * (1 - jitter + 2 * jitter * rand())));
  return {
    /** May this key be tried now? */
    ready(key) { return (m.get(key)?.until || 0) <= clock(); },
    /** Record a failure. Returns { n, waitMs, until }. */
    fail(key) {
      const n = (m.get(key)?.n || 0) + 1;
      const waitMs = spread(Math.min(maxMs, baseMs * 2 ** Math.min(n - 1, 40)));
      const e = { n, waitMs, until: clock() + waitMs };
      m.set(key, e);
      return e;
    },
    /** Record a success: the next failure starts from baseMs again. */
    ok(key) { m.delete(key); },
    get(key) { return m.get(key) || null; },
    /** Forget keys whose wait ended long ago (bounds the map when keys come and go). */
    prune(olderThanMs = maxMs * 2) {
      const t = clock();
      for (const [k, e] of m) if (t - e.until > olderThanMs) m.delete(k);
    },
    get size() { return m.size; },
  };
}

/** One spread wait, for a fixed retry interval that only needs drift (no doubling). */
export function jittered(ms, jitter = 0.2, rand = Math.random) {
  return Math.max(0, Math.round(ms * (1 - jitter + 2 * jitter * rand())));
}
