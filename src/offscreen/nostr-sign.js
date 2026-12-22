// SIGNING P2P CONNECTION MESSAGES OFF THE OFFSCREEN PAGE'S THREAD (#1102 item 7). Trystero finds peers over Nostr relays,
// and every offer, answer, candidate and announcement must be a signed event. It signs in plain JavaScript, a few ms each,
// once per relay, on the thread that also carries every database query. A peer that kept reconnecting with new ids (the
// 12-16 outage, replayed by tools/test-p2p-hostile.mjs) kept that thread 93% busy with signatures: queries went
// unanswered while the database itself was idle. So:
//   - signatures are made in a worker of their own;
//   - an event is signed once and its signature reused for the other relays (same id = same event);
//   - at most MAX_PENDING connection messages wait; more are dropped, as a relay may do too, and Trystero tries again.
//     Our own announcements are never dropped.
// vite.config.js (trystero-sign-off-thread) routes Trystero's signing here through globalThis.__nostrSign.
const MAX_PENDING = 400, KEEP = 500;

export function createSigner({ makeWorker, onDrop = () => {}, maxPending = MAX_PENDING }) {
  let worker = null, broken = false, n = 0, dropped = 0;
  const pending = new Map();   // n -> { ok, local }
  const made = new Map();      // event id -> promise of its signature, newest last
  const local = (p) => p.local().then(p.ok, p.no);
  const fail = () => { broken = true; try { worker?.terminate(); } catch {} worker = null; const all = [...pending.values()]; pending.clear(); all.forEach(local); };
  const viaWorker = (id, key, inPage) => new Promise((ok, no) => {
    const p = { ok, no, local: inPage };
    if (broken) return void local(p);
    try {
      if (!worker) {
        worker = makeWorker();
        worker.onmessage = ({ data }) => { const q = pending.get(data.n); if (!q) return; pending.delete(data.n); if (data.sig) q.ok(data.sig); else local(q); };
        worker.onerror = fail;
      }
      pending.set(++n, p); worker.postMessage({ n, id, key });
    } catch { pending.delete(n); fail(); local(p); }
  });
  // -> the signature, or null when the message is to be dropped.
  const sign = (id, key, inPage, mustSend = false) => {
    const k = Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('');
    let s = made.get(k); if (s) return s;
    if (!mustSend && pending.size >= maxPending) { onDrop(++dropped); return Promise.resolve(null); }
    s = viaWorker(id, key, inPage); made.set(k, s); s.catch(() => made.delete(k));
    if (made.size > KEEP) made.delete(made.keys().next().value);
    return s;
  };
  return { sign, stats: () => ({ pending: pending.size, dropped, signed: n, broken }) };
}

export function installSigner(onDrop) {
  const signer = createSigner({ makeWorker: () => new Worker(new URL('./nostr-sign-worker.js', import.meta.url), { type: 'module' }), onDrop });
  globalThis.__nostrSign = signer.sign;
  return signer;
}
