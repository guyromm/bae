// The Settings page's list of declared settings that have no value yet (#37/14). Usage: node tools/test-meta-settings.mjs
import { unsetSettings, describeMeta, ENGINE_META_KEYS } from '../src/worker/meta-keys.js';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const by = (rows) => new Map(rows.map((r) => [r.key, r]));
const eng = by(unsetSettings(['p2p_enabled'], ENGINE_META_KEYS));
ok(!eng.has('p2p_enabled'), 'a set key is not listed twice');
ok(eng.get('p2p_range_warm_cap')?.isSet === false && eng.get('p2p_range_warm_cap').declared.default === '4', 'an unset engine setting is listed with its default');
ok(!eng.has('schema_version') && ![...eng.keys()].some((k) => k.includes('*')), 'no runtime state, no patterns');
ok(eng.get('remote_ui_token')?.hidden === 'secret' && eng.get('remote_ui_token').declared.default === null, 'a secret stays hidden and shows no default');
const decls = [{ key: 'zz_pages', type: 'int', default: '30' }, { key: 'zz_cursor', type: 'string', kind: 'state' }, { pattern: 'zz_prio:*', type: 'int' }, { key: 'zz_pass', type: 'string', secret: true, default: 'x' }];
const app = by(unsetSettings([], decls, ['zz_autocollect', null, 'zz_pages', 'zz_unknown'], decls));
ok(app.size === 3 && app.has('zz_pages') && app.has('zz_pass') && app.has('zz_autocollect'), `the app's settings plus its named switch, no undeclared key: ${[...app.keys()]}`);
ok(app.get('zz_autocollect').declared.type === 'bool' && app.get('zz_autocollect').declared.default === '0', 'the switch takes the engine pattern');
ok(app.get('zz_pass').declared.default === null, 'a secret\'s default is never sent');
ok(describeMeta('zz_pages', '12', decls).declared.default === '30', 'a set key carries its default too');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
