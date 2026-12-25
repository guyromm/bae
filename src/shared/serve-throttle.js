// SERVING THROTTLE, moved out of p2p-node.js so it can be tested (tools/test-serve-throttle.mjs). One seed frame is
// regenerated from the DB at a time across all seeds, and after each one the chain pauses before the next starts, so
// serving never takes the DB connection for itself. The asking peer gets its piece as soon as the regen finishes.
//
// PAUSE FOR WORK DONE, NOT FOR TIME WAITED (#393/9, 2026-12-25). The pause was 2x the regen's wall time, and a regen's
// read waits in the low-priority line behind everything else. Measured 12-25 on the sending host: "regen 100 s; the next
// regen waits 199 s" while other work held the DB: the busier the DB was, the longer serving slept AFTERWARDS, with the DB
// free again. Every piece behind it was answered after a peer's 30 s limit, so the wire dropped and a 1 GB seed used up its
// 10 tries at 8%. The line wait (reported by the caller through waited(ms)) no longer counts, and one pause is at most
// MAX_PAUSE_MS, because the time after dispatch can still hold a wait for the worker's own lock.
//
// NOBODY WAITING, NO REGEN: a piece that sat in line past the peer's limit and whose seed has no connection left is dropped
// instead of built (12-25: pieces "answered after 868 s" to peers gone for 14 min, each delaying the ones still wanted).
export const PEER_WAIT_MS = 30_000;   // WebTorrent's PIECE_TIMEOUT
export const MAX_PAUSE_MS = 10_000;

export function createServeThrottle({ factor = () => 2, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let chain = Promise.resolve();
  return function throttled(fn, { wanted = null, onSlow = null } = {}) {
    const tq = now();
    let pause = 0;
    const run = chain.then(async () => {
      const t0 = now(), queued = t0 - tq;
      if (queued > PEER_WAIT_MS && wanted && !wanted()) throw new Error('nobody is waiting for this piece any more');
      let waited = 0;
      try { return await fn((ms) => { if (ms > 0) waited += ms; }); }
      finally {
        const ms = now() - t0, work = Math.max(0, ms - waited), f = Number(factor());
        pause = f > 0 ? Math.min(work * f, MAX_PAUSE_MS) : 0;
        if (queued + ms > 10_000) onSlow?.({ total: queued + ms, queued, regen: ms, waited: ms - work, pause });
      }
    });
    const gap = () => (pause > 0 ? sleep(pause) : undefined);
    chain = run.then(gap, gap);
    return run;
  };
}
