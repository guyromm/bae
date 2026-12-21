// p2p-dedupe.js — IDENTICAL REPEATED P2P MESSAGES COST NOTHING (#1102 item 5, 12-21).
//
// Why: the budget (p2p-budget.js) caps how often a peer may send and validation (p2p-validate.js) caps what one message
// may hold, but a message identical to one the same connection sent seconds ago still ran its handler again (catalog
// checks, seed lookups, bundle builds: DB work each time). A peer re-sends the same thing when its connections flap, when
// it answers both a join and a periodic tick, or on purpose. Now the second copy inside the window is dropped after one
// hash and one map lookup; only its time is kept (counted per identity for the P2P view).
//
// Key: (identity, connection, room, type, content). The connection (peer id) is part of it on purpose: a peer that
// reconnects under a new peer id must get its catalog read and its request answered again, since that new connection
// is the one we download from and reply to. A flood of new connections is the budget's job, not this one's.
// Content: the JSON text of the message, FNV-1a hashed, plus its length. Only messages up to MAX_CHARS are deduped; a
// bigger one (a bundle or a log envelope) is rare, and hashing it would cost more than it saves. Binary payloads are
// not deduped. The window is short (WINDOW_MS): honest periodic messages (catalogs every ~30 s) are never touched, and a
// duplicate's handler result would be at most that old.
// Pure logic; tests in tools/test-p2p-dedupe.mjs.

export const DEFAULTS = { windowMs: 15_000, maxChars: 256 * 1024, maxEntries: 50_000 };

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

// The message's text, or null when it is not deduped (binary, unserialisable, or too big).
export function textOf(data, maxChars = DEFAULTS.maxChars) {
  if (data == null) return 'null';
  if (typeof data === 'string') return data.length <= maxChars ? 's' + data : null;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return null;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return null;
  let s;
  try { s = JSON.stringify(data); } catch { return null; }
  return typeof s === 'string' && s.length <= maxChars ? s : null;
}

export function createDedupe(opts = {}, clock = () => Date.now()) {
  const O = { ...DEFAULTS, ...opts };
  const seen = new Map();     // key -> time first handled (insertion order = age order)
  const dropped = new Map();  // identity -> { count, lastAt }

  function prune(now) {
    for (const [k, t] of seen) { if (now - t < O.windowMs && seen.size <= O.maxEntries) break; seen.delete(k); }
  }

  /** Is this message a repeat to drop? → { dup: boolean }. `text` (optional): the message's JSON text when the caller
   *  already made it (null = not dedupable), so a message is serialised once. */
  function check(identity, peerId, room, type, data, text) {
    const now = clock();
    prune(now);
    const s = text === undefined ? textOf(data, O.maxChars) : (typeof text === 'string' && text.length <= O.maxChars ? text : null);
    if (s == null) return { dup: false };
    const key = `${identity}\u0000${peerId}\u0000${room}\u0000${type}\u0000${s.length}:${fnv1a(s)}`;
    const t = seen.get(key);
    if (t != null && now - t < O.windowMs) {
      let d = dropped.get(identity); if (!d) { d = { count: 0, lastAt: 0 }; dropped.set(identity, d); }
      d.count++; d.lastAt = now;
      return { dup: true };
    }
    seen.delete(key); seen.set(key, now);   // re-insert so the map stays in age order
    return { dup: false };
  }

  /** Per identity: repeats dropped so far, for the P2P view. */
  function stats() { return [...dropped.entries()].map(([identity, d]) => ({ identity, dupes: d.count, lastDupeAt: d.lastAt })); }

  // Forget counters of identities with no repeat for a day.
  function pruneStats() { const now = clock(); for (const [k, d] of dropped) if (now - d.lastAt > 86_400_000) dropped.delete(k); }

  return { check, stats, pruneStats, size: () => seen.size };
}
