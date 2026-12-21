// p2p-cost.js — WHAT EACH PEER COSTS US, PER HOUR (#1102 item 6, 12-21).
//
// Why: the budget (p2p-budget.js) refuses floods, but a peer that stays just under every limit can still take much of
// the one DB connection that capture shares. This counts, per peer identity over the last hour: messages handled,
// bytes in and out, and the time its handlers ran (wall time of each handler, which for P2P handlers is mostly DB work
// and DB queue wait). The P2P view shows it, and the share of the hour spent in one identity's handlers drives an alarm
// (the p2p-heal monitor reads the summary the node stores every 5 min).
// Time is kept in one-minute slots, 60 of them per identity, so memory stays bounded and the hour rolls.
// Pure logic; tests in tools/test-p2p-cost.mjs.

const MIN = 60_000;
const SLOTS = 60;

export function createCost(clock = () => Date.now()) {
  const ids = new Map();   // identity -> { label, slots: Map(minute -> {msgs, bytesIn, bytesOut, ms}) }

  function slotOf(identity, label) {
    const now = clock();
    let e = ids.get(identity);
    if (!e) { e = { label: null, slots: new Map(), lastAt: 0 }; ids.set(identity, e); }
    if (label) e.label = label;
    e.lastAt = now;
    const m = Math.floor(now / MIN);
    let s = e.slots.get(m);
    if (!s) {
      s = { msgs: 0, bytesIn: 0, bytesOut: 0, ms: 0 };
      e.slots.set(m, s);
      for (const k of e.slots.keys()) if (k <= m - SLOTS) e.slots.delete(k);
    }
    return s;
  }

  /** An inbound message was handled: its size and how long its handler ran. */
  function inbound(identity, label, bytes, ms) {
    const s = slotOf(identity, label);
    s.msgs++; s.bytesIn += Math.max(0, bytes || 0); s.ms += Math.max(0, ms || 0);
  }

  /** A message we sent to this identity. */
  function outbound(identity, label, bytes) {
    slotOf(identity, label).bytesOut += Math.max(0, bytes || 0);
  }

  /** Per identity over the last hour, most handler time first. sharePct = handler time / one hour. */
  function hour() {
    const m0 = Math.floor(clock() / MIN) - SLOTS;
    const out = [];
    for (const [identity, e] of ids) {
      const t = { identity, label: e.label, msgs: 0, bytesIn: 0, bytesOut: 0, ms: 0 };
      for (const [k, s] of e.slots) if (k > m0) { t.msgs += s.msgs; t.bytesIn += s.bytesIn; t.bytesOut += s.bytesOut; t.ms += s.ms; }
      if (t.msgs || t.bytesOut || t.ms) out.push({ ...t, ms: Math.round(t.ms), sharePct: Math.round((t.ms / (SLOTS * MIN)) * 1000) / 10 });
    }
    return out.sort((a, b) => b.ms - a.ms || b.msgs - a.msgs);
  }

  // Forget identities idle for a day.
  function prune() { const now = clock(); for (const [k, e] of ids) if (now - e.lastAt > 24 * 60 * MIN) ids.delete(k); }

  return { inbound, outbound, hour, prune };
}

/** Size of a P2P message in bytes (string length for JSON-shaped ones, a fair estimate). */
export function sizeOf(data) {
  if (data == null) return 0;
  if (typeof data === 'string') return data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
  try { return JSON.stringify(data)?.length || 0; } catch { return 0; }
}
