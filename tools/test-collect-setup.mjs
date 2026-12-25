#!/usr/bin/env node
// A collecting consumer package starts on its own pages and settings, once, and only inside its app (#1202/7).   node tools/test-collect-setup.mjs
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert';
import { cleanCollectSetup, applyCollectSetup } from '../src/shared/collect-setup.js';
const mk = (setup) => {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE fb_target (url TEXT PRIMARY KEY, label TEXT, revisit_hours INTEGER DEFAULT 6); CREATE TABLE ig_target (url TEXT PRIMARY KEY)`);
  if (setup) d.prepare(`INSERT INTO _meta VALUES ('collect_setup:facebook', ?)`).run(JSON.stringify(setup));
  const logs = [];
  return { d, logs, db: { query: async (s, a = []) => { const st = d.prepare(s); return /^\s*SELECT/i.test(s) ? { rows: st.all(...a) } : (st.run(...a), { rows: [] }); } },
    run() { return applyCollectSetup(this.db, 'facebook', 'fb_', (_, m) => logs.push(m)); },
    targets: () => d.prepare(`SELECT * FROM fb_target ORDER BY url`).all().map((r) => ({ ...r })), meta: (k) => d.prepare(`SELECT value FROM _meta WHERE key = ?`).get(k)?.value ?? null };
};
const S = { rows: { target: [{ url: 'https://a/', label: "O'Neil" }, { url: 'https://b/', label: null, revisit_hours: 12 }] }, meta: { fb_autocollect: '1', 'fb_since:https://a/': 5 } };
let x = mk(null);
assert.equal(await x.run(), false); assert.equal(x.targets().length, 0);                     // no setup: the app's own config is used
x = mk(S); assert.equal(await x.run(), true);
assert.deepEqual(x.targets(), [{ url: 'https://a/', label: "O'Neil", revisit_hours: 6 }, { url: 'https://b/', label: null, revisit_hours: 12 }]);
assert.equal(x.meta('fb_autocollect'), '1'); assert.equal(x.meta('fb_since:https://a/'), '5');
x.d.exec(`DELETE FROM fb_target WHERE url = 'https://a/'; UPDATE _meta SET value = '0' WHERE key = 'fb_autocollect'`);
assert.equal(await x.run(), true); assert.equal(x.targets().length, 1); assert.equal(x.meta('fb_autocollect'), '0');   // an app update does not undo the user's changes
x = mk(S); x.d.exec(`INSERT INTO _meta VALUES ('fb_autocollect', '0'); INSERT INTO fb_target (url, label) VALUES ('https://a/', 'mine')`); await x.run();
assert.equal(x.meta('fb_autocollect'), '0'); assert.equal(x.targets()[0].label, 'mine');     // what is there already stays
x = mk({ rows: { target: [{ url: 'https://c/', nope: 1 }, { url: 'https://d/' }] }, meta: { p2p_store_limit_bytes: '0', ig_x: '1', fb_ok: '1' } }); await x.run();
assert.deepEqual(x.targets().map((t) => t.url), ['https://d/']); assert.equal(x.meta('p2p_store_limit_bytes'), null); assert.equal(x.meta('ig_x'), null); assert.equal(x.meta('fb_ok'), '1');
assert.match(x.logs[0], /not applied: .*nope/);
assert.equal(cleanCollectSetup({ rows: { 'x"; DROP': [{ a: 1 }], t: [{ 'a"b': 1 }, { a: {} }] }, meta: { k: {} } }), null);
assert.equal(cleanCollectSetup(null), null);
x = mk({ meta: { fb_autocollect: '1' } });                                                  // settings only: the app keeps its own list
assert.equal(await x.run(), false); assert.equal(x.meta('fb_autocollect'), '1'); assert.equal(await x.run(), false);
x = mk({ rows: { 'bad name': [{}] }, meta: { fb_autocollect: '1' } }); assert.equal(await x.run(), true);   // rows meant but unusable: never the app's defaults
x = mk(null); x.d.exec(`INSERT INTO _meta VALUES ('collect_setup:facebook', '{broken')`); assert.equal(await x.run(), true);
console.log('ok');
