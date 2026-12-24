// coalesce(fn, gapMs): many calls close together become few runs (#393/9). The first call after a quiet time runs at once;
// calls during a run, or within gapMs after it ended, become ONE more run at the end of the gap, so the last change is
// always covered by a run that starts after it.
export function coalesce(fn, gapMs, { now = () => Date.now(), later = (f, ms) => setTimeout(f, ms) } = {}) {
  let running = false, waiting = false, endedAt = -Infinity;
  const plan = () => {
    if (waiting) return;
    waiting = true;
    if (!running) later(run, Math.max(0, endedAt + gapMs - now()));
  };
  const run = async () => {
    waiting = false; running = true;
    try { await fn(); } catch { /* the caller's fn reports its own errors; the next call must still run */ }
    running = false; endedAt = now();
    if (waiting) { waiting = false; plan(); }
  };
  return () => { if (!running && !waiting && now() - endedAt >= gapMs) run(); else plan(); };
}
