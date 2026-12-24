// node tools/test-trust-store.mjs: changes to the trust list made at the same time are all kept
import assert from 'node:assert';
import { changeTrustList } from '../src/shared/trust-store.js';
let value = null, fail = false; const tick = () => new Promise((r) => setTimeout(r, Math.random() * 5));
const q = async () => { await tick(); if (fail) throw new Error('busy'); return { rows: value == null ? [] : [{ value }] }; }, x = async (_s, [v]) => { await tick(); value = v; };
const add = (label) => changeTrustList(q, x, (l) => [...l, { label }]), labels = () => JSON.parse(value).map((t) => t.label);
await Promise.all([...'abcdefgh'].map(add)); assert.deepEqual(labels(), [...'abcdefgh']);
await Promise.all([add('i'), changeTrustList(q, x, (l) => l.filter((t) => t.label !== 'a')), add('j')]); assert.deepEqual(labels(), [...'bcdefghij']);
assert.equal(await changeTrustList(q, x, () => null), null); assert.equal(labels().length, 9);
fail = true; const before = value; await assert.rejects(add('k')); fail = false; assert.equal(value, before);
await assert.rejects(changeTrustList(async () => ({ error: 'locked' }), x, (l) => l)); assert.equal(value, before);
value = '{broken'; await assert.rejects(add('k')); assert.equal(value, '{broken');
value = before; await add('k'); assert.equal(labels().length, 10); console.log('ok');
