// WHERE A REQUEST STOPPED (#955). A web-dashboard request passes four stations: remote-ui (offscreen) -> service worker ->
// the offscreen queue -> the database worker, and back the same way. Now and then one gets no answer at all while others
// beside it do, and no station could say whether it had seen it. Each now keeps the times of its last requests in memory;
// remote-ui asks for them only when a request hangs, and writes one line.
export function createTrace(max = 400) {
  const m = new Map();
  return {
    mark(key, step, extra) {
      if (key == null) return;
      let t = m.get(key);
      if (!t) { m.set(key, t = {}); if (m.size > max) m.delete(m.keys().next().value); }
      t[step] = Date.now(); if (extra) Object.assign(t, extra);
    },
    get: (key) => m.get(key) || null,
  };
}
// sent: when remote-ui sent it; sw / off: the two traces (null = that station never saw it; sw undefined = it did not answer)
export function whereStopped({ sent, sw, off }) {
  const at = (t) => (t == null ? '-' : `+${((t - sent) / 1000).toFixed(1)}s`);
  let stop;
  if (sw === undefined) stop = 'the service worker does not answer at all';
  else if (!sw) stop = 'the service worker never received it (or was restarted since)';
  else if (!sw.posted) stop = 'the service worker received it and did not pass it on (waiting for the port to the offscreen page)';
  else if (sw.replied) stop = 'the service worker answered; the answer did not reach the caller';
  else if (!off) stop = 'passed on by the service worker, never arrived in the offscreen page';
  else if (!off.dispatched) stop = 'waiting in the offscreen queue';
  else if (!off.answered) stop = 'given to the database worker, no answer from it';
  else stop = off.portError ? `answered, but the port to the service worker failed: ${off.portError}` : 'answered by the offscreen page, never arrived in the service worker';
  return { stop, times: { received: at(sw?.received), posted: at(sw?.posted), queued: at(off?.queued), dispatched: at(off?.dispatched), answered: at(off?.answered), replied: at(sw?.replied) } };
}
