// The off-thread signer (src/offscreen/nostr-sign.js): one signature per event, bounded backlog, in-page fallback.
import assert from 'node:assert/strict';
import { createSigner } from '../src/offscreen/nostr-sign.js';
const id = (i) => Uint8Array.from({ length: 32 }, (_, k) => (k ? 7 : i)), key = new Uint8Array(32);
const page = () => Promise.resolve('page');
let posted = [], w; const make = () => (w = { postMessage: (m) => posted.push(m), terminate() {} });
let drops = 0; const s = createSigner({ makeWorker: make, maxPending: 3, onDrop: () => drops++ });
const a = s.sign(id(1), key, page), b = s.sign(id(1), key, page);
assert.equal(posted.length, 1); w.onmessage({ data: { n: 1, sig: 'S1' } });
assert.deepEqual([await a, await b, await s.sign(id(1), key, page)], ['S1', 'S1', 'S1']); assert.equal(posted.length, 1);
const waiting = [2, 3, 4].map((i) => s.sign(id(i), key, page));
assert.equal(await s.sign(id(5), key, page), null); assert.equal(drops, 1);
const must = s.sign(id(6), key, page, true); assert.equal(posted.length, 5);
w.onmessage({ data: { n: 2, error: 'x' } }); assert.equal(await waiting[0], 'page');
w.onerror(); assert.deepEqual(await Promise.all([...waiting, must]), ['page', 'page', 'page', 'page']);
assert.equal(await s.sign(id(7), key, page), 'page'); assert.equal(posted.length, 5);
const t = createSigner({ makeWorker: () => { throw new Error('no worker'); } }); assert.equal(await t.sign(id(8), key, page), 'page');
console.log('ok: signer');
