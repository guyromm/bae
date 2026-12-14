// Unit test for src/shared/instance-key.js (#884/2): node tools/test-instance-key.mjs
import { generateInstanceKey, validInstanceKey, signObject, verifyObject, canonical, fingerprint } from '../src/shared/instance-key.js';
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } console.log('ok', m); };
const k = await generateInstanceKey();
assert(await validInstanceKey(k), 'generated key is valid, fp matches');
assert(k.fp.startsWith('ik1:') && k.fp.length === 26, 'fingerprint shape ' + k.fp);
assert(canonical({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }) === '{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}', 'canonical sorts keys at every depth');
assert(canonical({ a: 1, b: undefined }) === '{"a":1}', 'undefined members dropped');
const post = { group: 'ops', body: 'שלום', created_at: '2026-12-14T05:00:00Z', author_key: k.fp, facts: { writer: 'agent' } };
const sig = await signObject(k, post);
assert(await verifyObject(k.pub, post, sig), 'signature verifies');
assert(await verifyObject(k.pub, { ...post, facts: { writer: 'agent' }, created_at: post.created_at }, sig), 'verifies with members in another order');
assert(!(await verifyObject(k.pub, { ...post, body: 'שלום!' }, sig)), 'tampered body rejected');
const k2 = await generateInstanceKey();
assert(!(await verifyObject(k2.pub, post, sig)), 'other key rejected');
assert(!(await verifyObject(k.pub, post, 'garbage')), 'garbage sig rejected without throwing');
assert(!(await validInstanceKey({ ...k, fp: k2.fp })), 'key with a wrong fingerprint is invalid');
assert((await fingerprint(k.pub)) === k.fp, 'fingerprint deterministic');
console.log('ALL OK');
