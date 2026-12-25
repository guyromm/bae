#!/usr/bin/env node
// What the setup screen says in each state (#37/17/2).   node tools/test-setup-state.mjs
import assert from 'node:assert';
import { setupView, wantedApps, readPackage, setupWords } from '../src/shared/setup-state.js';
const now = 1e12, A = (done) => ({ slug: 'facebook', name: 'Facebook', done });
const P = (o = {}) => ({ up: true, now, upSince: now - 300e3, net: true, relays: { open: 5, total: 5 }, joinFailedAt: null, sender: { name: 'red-fox', online: true, lastSeen: now }, code: {}, data: { active: 0, queued: 0, done: 0, doneBytes: 0, totalBytes: 0 }, store: {}, movedAt: now - 5e3, ...o });
const S = (o = {}) => ({ apps: [A(false)], ready: true, needScripts: true, scriptsOff: false, sitesOff: false, openedAt: now - 300e3, now, p2p: P(), ...o });
const ids = (v) => v.problems.map((p) => p.id).join();
assert.deepEqual(wantedApps({ scope: { apps: ['facebook', 'engine', 'facebook', 3] } }, null), ['facebook']);
assert.deepEqual(wantedApps(null, [{ bundle: { slug: 'x' } }]), ['x']);
const files = (m) => (u) => Promise.resolve(m[u] ? { ok: true, json: async () => m[u] } : { ok: false });
assert.equal(await readPackage((p) => p, files({ 'bootstrap.json': { trustSecrets: [] } })), null);            // a dev or plain install: no setup screen
assert.deepEqual(await readPackage((p) => p, files({ 'bootstrap.json': { scope: { apps: ['x'], collect: false, tables: [] } } })), { apps: ['x'], viewOnly: true, noData: true });
let v = setupView(S()); assert.equal(v.state, 'work'); assert.equal(ids(v), ''); assert.match(v.apps[0].text, /waiting for the sender/); assert.match(v.moved, /5 seconds/);
v = setupView(S({ p2p: P({ code: { facebook: { phase: 'part', part: 3, parts: 9 } } }) })); assert.match(v.apps[0].text, /part 3 of 9/);
const away = { name: 'red-fox', online: false, lastSeen: now - 2 * 3600e3 };
v = setupView(S({ p2p: P({ sender: away }) })); assert.equal(v.state, 'wait'); assert.equal(ids(v), 'sender'); assert.match(v.problems[0].text, /2 hours ago/);
assert.match(setupView(S({ p2p: P({ sender: { ...away, lastSeen: null } }) })).problems[0].text, /Not seen yet/);
assert.equal(ids(setupView(S({ p2p: P({ sender: away, upSince: now - 20e3 }) }))), '');                         // still meeting: not a problem yet
v = setupView(S({ p2p: P({ sender: away, relays: { open: 0, total: 5 } }) })); assert.equal(ids(v), 'relays'); assert.equal(v.state, 'broken');
assert.equal(ids(setupView(S({ p2p: P({ sender: away, joinFailedAt: now - 60e3 }) }))), 'network');
assert.equal(ids(setupView(S({ p2p: P({ net: false, sender: away }) }))), 'offline');                            // one cause, not three
assert.equal(ids(setupView(S({ p2p: P({ store: { held: true, freeBytes: 1e9 } }) }))), 'disk');
assert.equal(ids(setupView(S({ p2p: P({ store: { held: true, overLimit: true, limitBytes: 20e9 } }) }))), 'limit');
v = setupView(S({ p2p: P({ movedAt: now - 240e3 }) })); assert.equal(v.state, 'work'); assert.equal(ids(v), 'stall'); assert.equal(v.moved, '');   // slow is not called broken
v = setupView(S({ p2p: P({ code: { facebook: { phase: 'failed', error: 'boom' } } }) })); assert.equal(v.state, 'broken'); assert.match(v.problems[0].text, /boom/);
v = setupView(S({ apps: [A(true)], scriptsOff: true })); assert.equal(v.state, 'step'); assert.equal(v.problems[0].button, 'settings');
assert.equal(setupView(S({ apps: [A(true)], scriptsOff: true, needScripts: false })).state, 'ready');
assert.equal(ids(setupView(S({ apps: [A(true)], sitesOff: true }))), 'sites');
v = setupView(S({ apps: [A(true)], p2p: P({ data: { active: 1, queued: 3, done: 6, doneBytes: 12e6, totalBytes: 80e6 } }) }));
assert.equal(v.state, 'ready'); assert.match(v.data.text, /6 of 10 files, 12 MB of 80 MB/); assert.equal(v.data.pct, 15);
assert.equal(setupView(S({ apps: [A(true)], p2p: P({ sender: away }) })).problems.length, 0);                    // everything is in: an absent sender is no news
assert.equal(ids(setupView(S({ ready: false, p2p: null }))), 'engine');
const he = setupWords('he-IL'), en = setupWords('en');
const same = (a, b, p = '') => { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { assert.equal(typeof a[k], typeof b[k], p + k); if (a[k] && typeof a[k] === 'object') same(a[k], b[k], p + k + '.'); } };
same(he, en); assert.match(setupView(S(), 'he').title, /מתקינים/);
console.log('ok');
