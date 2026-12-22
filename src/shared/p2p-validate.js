// p2p-validate.js — SHAPE AND SIZE CHECKS ON EVERY INBOUND P2P MESSAGE (#1102 item 3, 12-19).
//
// Why: the per-identity budget (p2p-budget.js) caps how OFTEN a peer may send; this caps WHAT one message may hold,
// before any handler (and so any DB work) runs. A peer could otherwise send one catalog with a million apps, a bundle
// request with a giant `have` list, a seed request with a non-number id, or a payload that is not an object at all
// (the engine-catalog handler used to throw on null). A message that fails is dropped, logged with the reason, and
// counts as a refusal against the sender's budget, so a peer that keeps sending garbage is ignored for a while.
//
// The limits are generous next to honest traffic (12-19 on the busiest dev host: 40 apps in the engine catalog, at most
// 36 closed ranges for one table, 11k git objects in the biggest repo), so only a broken or hostile peer trips them.
// Checks are O(fields), never a deep walk of a big payload: an array's length is checked, and only small arrays have
// each item looked at. Pure logic; tests in tools/test-p2p-validate.mjs.

export const LIMITS = {
  name: 128,            // slugs, display names, table names, flavors, scopes
  id: 256,              // request ids, peer ids, shas, heads
  catalogApps: 500,     // engine catalog: apps advertised by one peer
  seeds: 2000,          // data catalog: open seeds of one app
  rangeSeeds: 20000,    // data catalog: closed ranges of one app
  tables: 2000,         // data catalog: tables of one app
  zipMembers: 2000,
  objects: 500000,      // git objects in one bundle message
  have: 500000,         // object ids in a v2 bundle request
  parts: 100000,
  cards: 10,            // app cards in one ask or answer (app-cards.js MAX_ASK)
  icon: 64 * 1024,
  error: 2000,          // an error string a peer sends back
  envelope: 64 * 1024 * 1024,   // an encrypted log envelope, as a string
};

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.length <= max;
const optStr = (v, max) => v == null || str(v, max);
const int = (v) => Number.isSafeInteger(Number(v)) && v !== '' && v !== null && typeof v !== 'boolean';
const optInt = (v) => v == null || int(v);
const arr = (v, max) => Array.isArray(v) && v.length <= max;
const optArr = (v, max) => v == null || arr(v, max);

// Each check returns null when the message is fine, else the reason (short, for the log).
const CHECKS = {
  engine(m) {
    if (!isObj(m)) return 'not an object';
    if (!optStr(m.displayName, LIMITS.name)) return 'bad displayName';
    if (!optArr(m.scrapers, LIMITS.catalogApps)) return `scrapers not a list of <= ${LIMITS.catalogApps}`;
    for (const s of m.scrapers || []) {
      if (!isObj(s)) return 'a scraper entry is not an object';
      if (!optStr(s.slug, LIMITS.name) || !optStr(s.id, LIMITS.name) || !optStr(s.head, LIMITS.id)) return 'a scraper entry has a bad slug/id/head';
    }
    if (m.identity != null && !isObj(m.identity)) return 'identity not an object';
    return null;
  },
  seeds(m) {   // a data catalog
    if (!isObj(m)) return 'not an object';
    if (!optStr(m.displayName, LIMITS.name)) return 'bad displayName';
    if (!optArr(m.seeds, LIMITS.seeds)) return `seeds not a list of <= ${LIMITS.seeds}`;
    if (!optArr(m.rangeSeeds, LIMITS.rangeSeeds)) return `rangeSeeds not a list of <= ${LIMITS.rangeSeeds}`;
    if (!optArr(m.tables, LIMITS.tables)) return `tables not a list of <= ${LIMITS.tables}`;
    for (const s of m.seeds || []) if (!isObj(s) || !optInt(s.id) || !optStr(s.table, LIMITS.name) || !optStr(s.magnet, 8192)) return 'a seed entry is malformed';
    for (const s of m.rangeSeeds || []) if (!isObj(s) || !optInt(s.id) || !optStr(s.table, LIMITS.name) || !optInt(s.lo) || !optInt(s.hi) || !optStr(s.magnet, 8192)) return 'a range entry is malformed';
    return null;
  },
  seedwant(m) {
    if (!isObj(m)) return 'not an object';
    if (!int(m.seedId)) return 'seedId not an integer';
    return null;
  },
  zipmembers(m) {
    if (!isObj(m)) return 'not an object';
    if (!arr(m.members, LIMITS.zipMembers)) return `members not a list of <= ${LIMITS.zipMembers}`;
    for (const x of m.members) if (!isObj(x) || !optStr(x.peer_id, LIMITS.id) || !optStr(x.peer_name, LIMITS.name) || !optInt(x.depth)) return 'a member entry is malformed';
    return null;
  },
  reqbundle(m) {
    if (!isObj(m)) return 'not an object';
    if (!str(m.slug, LIMITS.name)) return 'bad slug';
    if (!optInt(m.v)) return 'bad version';
    if (!optArr(m.have, LIMITS.have)) return `have not a list of <= ${LIMITS.have}`;
    if (m.have && m.have.some((x) => !str(x, LIMITS.id))) return 'have holds a non-id';
    return null;
  },
  sendbundle(m) {
    if (!isObj(m)) return 'not an object';
    if (!optStr(m.slug, LIMITS.name)) return 'bad slug';
    if (m.error != null) return str(m.error, LIMITS.error) ? null : 'error too long';
    if (!optInt(m.v) || !optInt(m.part) || !optInt(m.parts)) return 'bad v/part/parts';
    if (m.parts != null && (Number(m.parts) < 1 || Number(m.parts) > LIMITS.parts)) return `parts outside 1..${LIMITS.parts}`;
    if (m.part != null && (Number(m.part) < 0 || (m.parts != null && Number(m.part) >= Number(m.parts)))) return 'part outside 0..parts-1';
    if (!optArr(m.objects, LIMITS.objects)) return `objects not a list of <= ${LIMITS.objects}`;
    if (!optStr(m.head, LIMITS.id) || !optStr(m.scraperId, LIMITS.name)) return 'bad head/scraperId';
    if (m.refs != null && !Array.isArray(m.refs) && !isObj(m.refs)) return 'bad refs';
    return null;
  },
  reqgraph(m) {
    if (!isObj(m)) return 'not an object';
    if (!str(m.slug, LIMITS.name)) return 'bad slug';
    if (!optStr(m.reqId, LIMITS.id)) return 'bad reqId';
    return null;
  },
  sendgraph(m) {
    if (!isObj(m)) return 'not an object';
    if (!optStr(m.reqId, LIMITS.id) || !optStr(m.slug, LIMITS.name)) return 'bad reqId/slug';
    if (m.error != null && !str(String(m.error), LIMITS.error)) return 'error too long';
    return null;
  },
  reqcard(m) {
    if (!isObj(m)) return 'not an object';
    if (!arr(m.slugs, LIMITS.cards) || m.slugs.some((x) => !str(x, LIMITS.name))) return `slugs not a list of <= ${LIMITS.cards} names`;
    return null;
  },
  sendcard(m) {
    if (!isObj(m)) return 'not an object';
    if (!arr(m.cards, LIMITS.cards)) return `cards not a list of <= ${LIMITS.cards}`;
    for (const c of m.cards) if (!isObj(c) || !str(c.slug, LIMITS.name) || !optStr(c.head, LIMITS.id) || !optStr(c.icon, LIMITS.icon) || !optStr(c.name, 1000) || !optStr(c.tagline, 1000) || !optStr(c.description, 5000) || !optStr(c.category, 1000) || !optArr(c.domains, 200)) return 'a card is malformed';
    return null;
  },
  reqlogs(m) {
    if (m == null) return null;   // an empty ask means "everything since 0"
    if (!isObj(m)) return 'not an object';
    if (!optStr(m.scope, LIMITS.name) || !optInt(m.sinceId) || !optInt(m.limit)) return 'bad scope/sinceId/limit';
    return null;
  },
  sendlogs(m) {
    if (!isObj(m)) return 'not an object';
    if (m.envelope != null && typeof m.envelope === 'string' && m.envelope.length > LIMITS.envelope) return 'envelope too big';
    if (!optInt(m.count) || !optInt(m.maxId)) return 'bad count/maxId';
    return null;
  },
};

/** null = fine; else a short reason. An action without a check only has to be an object, an array or a string. */
export function validateInbound(action, msg) {
  try {
    const check = CHECKS[action];
    if (check) return check(msg);
    return msg == null ? 'empty message' : null;
  } catch (e) {
    return `check failed: ${String(e?.message || e).slice(0, 80)}`;
  }
}
