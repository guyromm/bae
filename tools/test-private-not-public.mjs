#!/usr/bin/env node
// A private app's code is never in the public export unless its root is listed on purpose (#37/16), with or without grafts.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const g = readFileSync(new URL('../src/db/scraper-git.js', import.meta.url), 'utf8');
const a = g.indexOf('  let anyGraft = false, slugRoots = new Set();'), b = g.indexOf("  const refs = [{ ref: 'refs/heads/master'", a);
assert.ok(a > 0 && b > a);
const gate = new Function('db', 'slug', 'roots', 'zipNamed', `return (async () => {${g.slice(a, b)}; return 'published'; })()`);
const db = (grafts, priv) => ({ query: async (sql, p) => ({ rows: /FROM app_private/.test(sql) ? [{ n: priv.includes(p[0]) ? 1 : 0 }]
  : /COUNT\(\*\)/.test(sql) ? [{ n: Object.keys(grafts).length }] : (grafts[p[0]] ? [{ commit_sha: grafts[p[0]] }] : []) }) });
const R = ['a'.repeat(40)];
assert.equal(await gate(db({}, []), 'open', R), 'published');
await assert.rejects(gate(db({}, ['bank']), 'bank', R), /private app/);            // no graft rows at all: a consumer install
await assert.rejects(gate(db({ open: R[0] }, ['bank']), 'bank', R), /private app/);
assert.equal(await gate(db({ bank: R[0] }, ['bank']), 'bank', R), 'published');    // listed on purpose
await assert.rejects(gate(db({ open: R[0] }, []), 'other', R), /not publishable/); // unchanged
assert.equal(await gate(db({ open: R[0] }, ['bank']), 'bank', R, true), 'published');   // a member of a zip that names the app
// 'new': a zip's member asks for an app that is announced to everyone (#37/17/1)
assert.equal(await gate(db({ open: R[0] }, []), 'fresh', R, 'new'), 'published');                       // made here lately: no published root on record
await assert.rejects(gate(db({ old: 'b'.repeat(40) }, []), 'old', R, 'new'), /not publishable/);         // has a published root, runs on another history
await assert.rejects(gate(db({ open: R[0] }, ['bank']), 'bank', R, 'new'), /private app/);
const p = readFileSync(new URL('../src/offscreen/p2p-node.js', import.meta.url), 'utf8');
assert.match(p, /scrapers = \(sres\?\.scrapers \|\| \[\]\)\.filter\(s => !s\.private &&/);
console.log('ok: private apps are neither announced nor published');
