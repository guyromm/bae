#!/usr/bin/env node
// A finished download left over from before a restart is ingested only while its table is switched on (#1278/1).
// Runs the real recoverStagedDownloads / getTableDlConfig from src/offscreen/p2p-node.js on fake files.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const src = readFileSync(new URL('../src/offscreen/p2p-node.js', import.meta.url), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
const code = cut('const AUTO_DL_TABLE_DEFAULTS', 'let autoDownloadConfig') + cut('function getTableDlConfig', '// Injected by init()')
  + cut('const STAGED_RE', '// RANGE CONTEXT') + cut('const STAGED_RECOVER_WAIT_MS', "const SEED_CACHE_DIR");
async function run(cfg, tables, inScope = () => true) {
  const files = new Map(tables.map((t, i) => [`${'A'.repeat(20)}_${i + 1}__${t}.data.jsonl.zst`, 1]));
  const dir = { async *[Symbol.asyncIterator]() { for (const n of [...files.keys()]) yield [n, { kind: 'file', getFile: async () => ({ lastModified: 1 }) }]; },
    removeEntry: async (n) => { files.delete(n); } };
  const navigator = { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } };
  const ingested = [], logs = [];
  const seeds = tables.map((t, i) => ({ id: i + 1, table: t, flavor: 'data' }));
  const dataPeers = new Map([['room', new Map([['A'.repeat(20), { seeds }]])]]);
  const f = new Function('navigator', 'autoDownloadConfig', 'tableInConsumerScope', 'dataPeers', 'activeDownloads', 'stagedInUse',
    'rangeDone', 'rangeStaged', 'rangeDl', 'logMsg', 'persistP2p', 'runAnalyze', code + '; return recoverStagedDownloads;');
  await f(navigator, cfg, inScope, dataPeers, new Map(), new Set(), new Map(), new Map(), new Map(), (m) => logs.push(m), () => {},
    async (_k, n) => { ingested.push(n.split('__')[1].split('.')[0]); })();
  assert.ok(!logs.some((l) => /failed/.test(l)), logs.join('\n'));
  return { ingested, left: files.size, logs };
}
let r = await run({}, ['a_snapshot', 'b_snapshot']);
assert.deepEqual(r.ingested, ['a_snapshot', 'b_snapshot']);                     // default: everything is on
r = await run({ a_snapshot: { enabled: false } }, ['a_snapshot', 'b_snapshot']);
assert.deepEqual(r.ingested, ['b_snapshot']); assert.equal(r.left, 1);          // off: removed, never ingested
r = await run({ a_snapshot: { enabled: true, flavors: ['ids'] } }, ['a_snapshot']);
assert.deepEqual(r.ingested, []); assert.equal(r.left, 0);                      // on for ids only
r = await run({ a_snapshot: { minDiffRows: 5 } }, ['a_snapshot'], () => false);
assert.deepEqual(r.ingested, []);                                              // outside a scoped install's tables
console.log('ok: leftovers follow the download switch');
