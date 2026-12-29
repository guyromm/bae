// THE FAST LANE FOR AN EXPORT (12-29, #1252/9). A captured row waited twice: for the snapshot pass that writes it to its table
// (every 30 min, all tables, 35-50 s) and for the push after it, so a receiver that alerts people got a new ad 21 minutes
// late at the median. push_options {"fast_minutes": N} on a remote runs both steps for that remote's one table every N
// minutes: one table's pass takes 1-2 s even for half an hour of rows. Everything else keeps its own pace.
// The normal pass and push stay as they are and pick up whatever a fast turn missed.
export function fastMinutes(remote) {
  try { const n = Number(JSON.parse(remote?.push_options || 'null')?.fast_minutes); return n >= 1 && n < 30 ? n : 0; } catch { return 0; }
}

// Which remotes are due, given the start of each one's last turn. 15 s of slack: alarms don't fire to the second.
export function dueFast(remotes, last, now) {
  return remotes.filter((r) => { const m = fastMinutes(r); return m && now - (last[r.id] || 0) >= m * 60_000 - 15_000; });
}

// One turn. ask(message, timeoutMs) talks to the worker. A turn whose pass or push was busy isn't stamped, so the next minute
// tries again. One pass serves all due remotes of the same table. Returns the new stamps.
export async function fastTurn(ask, last, now = Date.now()) {
  const res = await ask({ type: 'db:query', sql: `SELECT id, snapshot_table, push_options FROM sync_remote WHERE enabled = 1 AND push_options LIKE '%fast_minutes%'`, params: [] }, 30_000);
  const due = dueFast(res?.rows || [], last, now), out = { ...last };
  if (!due.length) return out;
  const pass = await ask({ type: 'snap:run', trigger: 'fast', only: [...new Set(due.map((r) => r.snapshot_table))] }, 120_000);
  if (pass?.skipped) return out;
  for (const r of due) {
    const p = await ask({ type: 'sync:push-run', remoteId: r.id, light: true }, 120_000);
    if (!p?.skipped) out[r.id] = now;
  }
  return out;
}
