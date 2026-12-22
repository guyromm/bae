// p2p-budget.js — INBOUND P2P BUDGETS PER PEER IDENTITY (#1102 item 2, 12-16).
//
// Why: on 12-16 one honest peer whose connections kept re-forming re-sent its catalog ~5 a second, each with a fresh
// peer id, and every catalog ran DB-backed checks: capture died for 52 min. A malicious peer could do the same on
// purpose, on any action. So every inbound P2P message passes a budget BEFORE its handler (and so before any DB work):
//   1. per identity, room and action (e.g. 60 code catalogs a minute from one peer in one room; a peer sends one data
//      catalog per app room, ~35 rooms, so a limit across rooms refused an honest peer on 12-17),
//   2. per identity, all actions together,
//   3. per room and action, all peers together (the cap a crowd of throwaway identities cannot get past).
// Identity is the caller's choice of key: a verified signed identity (instance key fingerprint) when there is one,
// else the peer's name in a gated (trust/zip) room, else one shared 'public' key for unauthenticated strangers.
// Over budget: the message is dropped and counted. An (identity, room, action) refused REFUSE_STRIKES times inside a
// minute is ignored for a growing period (1 min, doubling to 1 h); an hour without refusals clears its record. The
// penalty is per action, not per identity (12-17): an honest peer whose connections flapped re-sent its data catalogs,
// and an identity-wide penalty then also dropped its engine catalogs for minutes after it had recovered.
// Pure logic (no Trystero, no DB) so the test can drive it with a fake clock: tools/test-p2p-budget.mjs.

const MIN = 60_000;

// Messages per minute. Generous for honest traffic (catalogs every ~30 s, one bundle/graph request per app at a time),
// tight enough that a flood never reaches the DB.
export const DEFAULT_LIMITS = {
  perAction: {
    engine: 60, seeds: 60, zipmembers: 30, seedwant: 60,   // engine, seeds: honest bursts on rejoin/restart passed 12 and 30 (12-17)
    reqbundle: 30, sendbundle: 30, reqgraph: 30, sendgraph: 60,
    reqcard: 12, sendcard: 12,   // 10 cards each: 120 apps a minute
    reqlogs: 6, sendlogs: 12,
  },
  perActionDefault: 60,
  perIdentity: 2400,         // all rooms and actions together (35+ app rooms x catalog + want + requests)
  perRoomAction: { engine: 300, seeds: 240, zipmembers: 300 },
  perRoomActionDefault: 600,
  publicFactor: 0.5,          // the shared 'public' identity gets half of each per-identity limit
  refuseStrikes: 20,          // refusals inside a minute that put an identity in the penalty box
  penaltyMinMs: MIN,
  penaltyMaxMs: 60 * MIN,
  forgiveMs: 60 * MIN,
};

// A sliding one-minute counter: timestamps of accepted events, oldest first.
function hit(list, now, limit) {
  while (list.length && now - list[0] >= MIN) list.shift();
  if (list.length >= limit) return false;
  list.push(now);
  return true;
}

export function createBudget(limits = DEFAULT_LIMITS, clock = () => Date.now()) {
  const L = { ...DEFAULT_LIMITS, ...limits, perAction: { ...DEFAULT_LIMITS.perAction, ...(limits.perAction || {}) },
              perRoomAction: { ...DEFAULT_LIMITS.perRoomAction, ...(limits.perRoomAction || {}) } };
  const ids = new Map();      // identity -> { act: Map(room|action -> times[]), all: times[], pen: Map(room|action -> {refusals, until, ms}), lastRefuseAt, msgs, refused, lastReason }
  const rooms = new Map();    // `${room}|${action}` -> times[]
  const idOf = (key) => {
    let e = ids.get(key);
    if (!e) { e = { act: new Map(), all: [], pen: new Map(), lastRefuseAt: 0, msgs: 0, refused: 0, lastReason: null }; ids.set(key, e); }
    return e;
  };

  // The refusal path, shared by allow() and strike(): count it, and REFUSE_STRIKES inside a minute open the penalty box.
  function refuser(e, p, now) {
    return (reason) => {
      e.refused++; e.lastReason = reason; e.lastRefuseAt = now; p.last = now;
      let newlyPenalised = false;
      if (!(now < p.until)) {
        while (p.refusals.length && now - p.refusals[0] >= MIN) p.refusals.shift();
        p.refusals.push(now);
        if (p.refusals.length >= L.refuseStrikes) {
          p.ms = Math.min(L.penaltyMaxMs, p.ms ? p.ms * 2 : L.penaltyMinMs);
          p.until = now + p.ms;
          p.refusals.length = 0;
          newlyPenalised = true;
        }
      }
      return { ok: false, reason, newlyPenalised };
    };
  }
  function penOf(e, ak, now) {
    let p = e.pen.get(ak); if (!p) { p = { refusals: [], until: 0, ms: 0, last: 0 }; e.pen.set(ak, p); }
    if (p.last && now - p.last > L.forgiveMs) { p.ms = 0; p.refusals.length = 0; }
    return p;
  }

  /** Should the message be handled? → { ok, reason, newlyPenalised } */
  function allow(identity, room, action) {
    const now = clock();
    const e = idOf(identity);
    e.msgs++;
    const ak = `${room}|${action}`;
    const p = penOf(e, ak, now);
    const refuse = refuser(e, p, now);
    if (now < p.until) return refuse(`${action}: ignored for ${Math.round((p.until - now) / 1000)} s more (flooding)`);
    const f = identity === 'public' ? L.publicFactor : 1;
    const perAct = Math.max(1, Math.floor((L.perAction[action] ?? L.perActionDefault) * f));
    let a = e.act.get(ak); if (!a) { a = []; e.act.set(ak, a); }
    // Check every limit before recording any, so a refused message costs no budget.
    const trim = (list) => { while (list.length && now - list[0] >= MIN) list.shift(); return list; };
    let r = rooms.get(ak); if (!r) { r = []; rooms.set(ak, r); }
    if (trim(a).length >= perAct) return refuse(`${action}: over ${perAct}/min for this peer`);
    if (trim(e.all).length >= Math.max(1, Math.floor(L.perIdentity * f))) return refuse(`over ${Math.floor(L.perIdentity * f)} messages/min for this peer`);
    if (trim(r).length >= (L.perRoomAction[action] ?? L.perRoomActionDefault)) return refuse(`${action}: room over ${L.perRoomAction[action] ?? L.perRoomActionDefault}/min (all peers)`);
    hit(a, now, Infinity); hit(e.all, now, Infinity); hit(r, now, Infinity);
    return { ok: true };
  }

  /** A message that passed allow() but failed validation (#1102 item 3): a refusal like any other, so a peer that keeps
   *  sending malformed messages lands in the penalty box too. → { ok: false, reason, newlyPenalised } */
  function strike(identity, room, action, reason) {
    const now = clock();
    const e = idOf(identity);
    return refuser(e, penOf(e, `${room}|${action}`, now), now)(reason);
  }

  /** Per identity, for the P2P view and the cost alarm (item 6). */
  function stats() {
    const now = clock();
    return [...ids.entries()].map(([identity, e]) => ({
      identity, msgs: e.msgs, refused: e.refused, lastReason: e.lastReason,
      ignoredForS: Math.max(0, ...[...e.pen.values()].map((p) => (now < p.until ? Math.round((p.until - now) / 1000) : 0))),
    }));
  }

  // Forget identities silent for a day (bounded memory under a churn of throwaway names).
  function prune() {
    const now = clock();
    for (const [k, e] of ids) {
      const last = Math.max(e.all[e.all.length - 1] || 0, e.lastRefuseAt || 0, ...[...e.pen.values()].map((p) => p.until || 0));
      if (now - last > 24 * 60 * MIN) ids.delete(k);
    }
    for (const [k, r] of rooms) { while (r.length && now - r[0] >= MIN) r.shift(); if (!r.length) rooms.delete(k); }
  }

  return { allow, strike, stats, prune };
}
