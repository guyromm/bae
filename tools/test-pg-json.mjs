#!/usr/bin/env node
// Rows sent to a Postgres receiver carry no U+0000; everything else, and the row itself, is unchanged.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pgJson } from '../src/shared/pg-json.js';
const row = { name: '\u0000𝿠𝜿', n: 5, none: null, flag: true, he: 'שלום "x"\n\\u0000', deep: { list: ['a\u0000b', 1] } }, copy = structuredClone(row);
const sent = pgJson([row]);
assert.ok(!/(^|[^\\])(\\\\)*\\u0000/.test(sent));                       // no escaped U+0000 on the wire
assert.deepEqual(JSON.parse(sent), [{ ...row, name: '𝿠𝜿', deep: { list: ['ab', 1] } }]);
assert.deepEqual(row, copy);                                            // the source row is untouched
const plain = [{ a: 'x', b: 1.5, c: null, d: undefined }];
assert.equal(pgJson(plain), JSON.stringify(plain));                     // nothing to strip: the same bytes
const push = readFileSync(new URL('../src/offscreen/sync-push.js', import.meta.url), 'utf8');
assert.equal((push.match(/pgJson\(/g) || []).length, 3);                // the push, the test insert, the re-send
console.log('ok: null characters are left out of exports only');
