// Tests for src/shared/p2p-validate.js (#1102 item 3). Run: node tools/test-p2p-validate.mjs
// Honest messages are built in the shapes p2p-node.js sends them; each must pass. Hostile ones must be refused.
import { validateInbound as v, LIMITS } from '../src/shared/p2p-validate.js';
import { createBudget } from '../src/shared/p2p-budget.js';

let pass = 0, fail = 0;
const ok = (name, action, msg) => { const r = v(action, msg); if (r === null) pass++; else { fail++; console.log(`FAIL ${name}: refused (${r})`); } };
const bad = (name, action, msg) => { const r = v(action, msg); if (r !== null) pass++; else { fail++; console.log(`FAIL ${name}: accepted`); } };
const sha = 'a'.repeat(40);

// ---- honest (shapes from localEngineCatalog, refreshDataCatalog/rangeSeedEntries, serveBundleNow, reqGraph, logs) ----
ok('engine catalog', 'engine', { displayName: 'peer-b', identity: { pub: 'x', status: { fp: 'ik1:x' }, sig: 's' },
  scrapers: Array.from({ length: 40 }, (_, i) => ({ slug: `app${i}`, scraperId: `app${i}`, tablePrefix: 'p_', head: sha, installedHead: null, objectCount: 3000, enabled: true, isEngine: i === 0 })) });
ok('engine catalog, old peer without identity', 'engine', { displayName: 'old', scrapers: [{ id: 'x', head: null }] });
ok('data catalog', 'seeds', { displayName: 'peer-b',
  seeds: [{ id: 41313, table: 'yad2_vehicles_cars_items_all_snapshot', flavor: 'ids', rows: 23366, timeFrom: null, timeTo: null, createdAt: '2026-12-19', magnet: 'magnet:?xt=urn:btih:' + sha, size: 260330 }],
  rangeSeeds: Array.from({ length: 36 }, (_, i) => ({ id: 100 + i, table: 't', flavor: 'data', lo: i * 1000, hi: i * 1000 + 999, rows: 1000, createdAt: 'x', infohash: sha, pairInfohash: null, magnet: null, size: 5, cold: true })),
  tables: [{ name: 't', rows: 5 }] });
ok('data catalog, old peer without rangeSeeds', 'seeds', { displayName: 'old', seeds: [] });
ok('seedwant', 'seedwant', { seedId: 41313 });
ok('zipmembers', 'zipmembers', { members: [{ peer_id: 'abc', peer_name: 'kid', depth: 0 }] });
ok('reqbundle v1', 'reqbundle', { slug: 'facebook' });
ok('reqbundle v2', 'reqbundle', { slug: 'engine', v: 2, have: Array.from({ length: 11005 }, () => sha) });
ok('sendbundle v1', 'sendbundle', { slug: 'facebook', scraperId: 'facebook', head: sha, objects: [{ sha, type: 'blob', content: 'x' }], refs: [{ ref: 'refs/heads/master', sha }] });
ok('sendbundle v2 part', 'sendbundle', { slug: 'engine', scraperId: 'engine', tablePrefix: null, v: 2, parts: 3, part: 0, objects: [] });
ok('sendbundle v2 last', 'sendbundle', { slug: 'engine', scraperId: 'engine', v: 2, parts: 3, part: 2, head: sha, refs: [], objects: [] });
ok('sendbundle error', 'sendbundle', { slug: 'facebook', error: 'store too big' });
ok('reqgraph', 'reqgraph', { reqId: 'peer:facebook:3', slug: 'facebook' });
ok('sendgraph', 'sendgraph', { reqId: 'peer:facebook:3', slug: 'facebook', graph: { commits: [] } });
ok('sendgraph error', 'sendgraph', { reqId: 'r', slug: 'x', error: 'no such app' });
ok('reqlogs', 'reqlogs', { scope: '*', sinceId: 0, limit: 2000 });
ok('reqlogs empty', 'reqlogs', undefined);
ok('sendlogs', 'sendlogs', { envelope: 'ciphertext', count: 5, maxId: 99 });
ok('unknown action, object', 'future', { a: 1 });

// ---- hostile ----
bad('engine null (used to throw in the handler)', 'engine', null);
bad('engine string', 'engine', 'hello');
bad('engine: a million apps', 'engine', { scrapers: new Array(LIMITS.catalogApps + 1).fill({ slug: 'x' }) });
bad('engine: huge slug', 'engine', { scrapers: [{ slug: 'x'.repeat(10_000) }] });
bad('engine: scraper not an object', 'engine', { scrapers: [42] });
bad('engine: huge name', 'engine', { displayName: 'x'.repeat(1000), scrapers: [] });
bad('data: too many ranges', 'seeds', { rangeSeeds: new Array(LIMITS.rangeSeeds + 1).fill({ id: 1 }) });
bad('data: range with string bounds', 'seeds', { rangeSeeds: [{ id: 1, lo: 'DROP', hi: 2 }] });
bad('data: seeds not a list', 'seeds', { seeds: 'all of them' });
bad('seedwant: non-number', 'seedwant', { seedId: '1; DROP TABLE r' });
bad('seedwant: missing', 'seedwant', {});
bad('seedwant: boolean', 'seedwant', { seedId: true });
bad('zipmembers: too many', 'zipmembers', { members: new Array(LIMITS.zipMembers + 1).fill({ peer_id: 'a' }) });
bad('reqbundle: no slug', 'reqbundle', { v: 2 });
bad('reqbundle: giant have', 'reqbundle', { slug: 'x', v: 2, have: new Array(LIMITS.have + 1).fill(sha) });
bad('reqbundle: have holds objects', 'reqbundle', { slug: 'x', v: 2, have: [{}] });
bad('sendbundle: part past parts', 'sendbundle', { slug: 'x', v: 2, parts: 2, part: 5, objects: [] });
bad('sendbundle: absurd parts', 'sendbundle', { slug: 'x', v: 2, parts: 1e9, part: 0, objects: [] });
bad('sendbundle: objects not a list', 'sendbundle', { slug: 'x', objects: 'zzz' });
bad('reqgraph: no slug', 'reqgraph', { reqId: 'r' });
bad('sendlogs: not an object', 'sendlogs', 7);
bad('unknown action, empty', 'future', null);

// ---- a malformed message counts against the sender's budget ----
{
  let now = 1_000_000; const b = createBudget({ refuseStrikes: 5 }, () => now); let pen = 0;
  for (let i = 0; i < 10; i++) { const r = b.allow('peer:junk', 'disc', 'engine'); if (r.ok) { const s = b.strike('peer:junk', 'disc', 'engine', 'malformed'); if (s.newlyPenalised) pen++; } now += 100; }
  if (pen === 1) pass++; else { fail++; console.log(`FAIL strikes penalise: ${pen}`); }
  if (!b.allow('peer:junk', 'disc', 'engine').ok) pass++; else { fail++; console.log('FAIL penalised peer still allowed'); }
  if (b.allow('peer:other', 'disc', 'engine').ok) pass++; else { fail++; console.log('FAIL other peer refused'); }
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
