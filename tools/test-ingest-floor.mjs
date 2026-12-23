#!/usr/bin/env node
// The free-space floor holds DURING an ingest, not only before it (#37/13). Runs the real guard and the real ingestFileBatched,
// cut out of src/offscreen/p2p-node.js, against a fake worker whose every batch eats 1 GB of headroom.
import { readFileSync } from 'fs';
import assert from 'assert';
const src = readFileSync(process.argv[2] || new URL('../src/offscreen/p2p-node.js', import.meta.url), 'utf8');
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert(i >= 0 && j > i, a); return src.slice(i, j); };
const code = cut('let _dlHeadroom = null', 'const _dlGuardMsg') + cut('async function waitForIngestHeadroom', '// PROVENANCE FOR AN INGEST')
  + cut('async function ingestFileBatched', '    try {\n      const total = Date.now() - tStart') + '    return end;\n  } catch (e) { return { error: e.message }; }\n}\n';
let now = 1e12, head = 6e9, batches = 0, low = Infinity; const log = [];
const file = { size: 8, slice: () => ({ arrayBuffer: async () => new Uint8Array([0x28, 0xB5, 0x2F, 0xFD]).buffer }) };
const dirs = { getDirectoryHandle: async () => ({ getFileHandle: async () => ({ getFile: async () => file }) }) };
const env = {
  navigator: { storage: { getDirectory: async () => dirs } }, storageHeadroom: async () => head, metaValue: async () => null,
  persistP2p: (l, m) => log.push(m), logMsg: () => {}, zstdReady: async () => {}, zDecompress: null, INGEST_BATCH_ROWS: 1, INGEST_BATCH_BYTES: 1e9,
  StreamDecoder: class { constructor(f) { this.f = f; } push() { this.f(new TextEncoder().encode('{"a":1}\n'.repeat(8))); } end() {} },
  Date: { now: () => now },
  // Each wait moves the clock 31 s; a held ingest (60 s wait) gets room back.
  setTimeout: (f, ms) => { now += 31_000; if (ms === 60_000) head += 4e9; setImmediate(f); },
  _queryWorker: async () => ({ rows: [{ b: 0 }] }),
  _execWorker: async (t) => { if (t === 'snap:ingest-batch') { batches++; low = Math.min(low, head); head -= 1e9; } return {}; },
};
const f = new Function(...Object.keys(env), code + 'return { waitForIngestHeadroom, ingestFileBatched };')(...Object.values(env));
await f.waitForIngestHeadroom('x');
const r = await f.ingestFileBatched('x', {}, {});
assert(!r.error, r.error);
assert.equal(batches, 8, 'every batch is stored in the end');
assert(low >= 3e9, `a batch was written with only ${low / 1e9} GB free`);
assert(log.some((m) => /holding ingest/.test(m)) && log.some((m) => /resumes/.test(m)), 'the hold and the resume are logged');
console.log(`ok: 8 batches, never written below ${low / 1e9} GB free`);

// STORE LIMIT (#1284): 20 GB limit, 18.5 GB used, plenty of disk: held at the limit, and the user raising it lets it finish.
head = 9e9; batches = 0; log.length = 0; now += 60_000;
let used = 18.5e9, limit = 20e9, atHold = null;
env.navigator.storage.estimate = async () => ({ usage: 1.7e9 });   // Chrome's figure is far too low, as on a real profile
env._queryWorker = async () => ({ rows: [{ b: used }] });
env.metaValue = async (k) => (k === 'p2p_store_limit_bytes' ? String(limit) : null);
env._execWorker = async (t) => { if (t === 'snap:ingest-batch') { batches++; used += 1e9; } return {}; };
env.setTimeout = (f, ms) => { now += 31_000; if (ms === 60_000) { atHold ??= { batches, used }; limit = 40e9; } setImmediate(f); };
const g = new Function(...Object.keys(env), code + 'return { ingestFileBatched };')(...Object.values(env));
const r2 = await g.ingestFileBatched('y', {}, {});
assert(!r2.error, r2.error);
assert.deepEqual(atHold, { batches: 2, used: 20.5e9 }, 'held by the first check at or above the limit');
assert.equal(batches, 8);
assert(log.some((m) => /has reached its 20\.0 GB limit/.test(m)), log.join(' | '));
console.log('ok: held at the 20 GB limit, went on after it was raised');
