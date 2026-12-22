// The launcher's "is this recorded tab still the worker's" rule (#1158/2). Usage: node tools/test-worker-tab-match.mjs
import { isWorkersOwnTab as own } from '../src/background/worker-tab-match.js';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const workerUrl = 'https://app.bank.example/statement#_vw_bank=1&_wi=0', appPatterns = ['*://app.bank.example/*', '*://www.bank.example/*'];
const t = (tabUrl, recordedBy, pats = appPatterns) => own({ tabUrl, workerUrl, recordedBy, appPatterns: pats });
ok(t('https://app.bank.example/other', 'id'), 'own host, full id');
ok(t('https://app.bank.example/other', 'wi'), 'own host, bare index');
ok(t('https://www.bank.example/after-logout', 'id'), 'declared sister host, full id: still the worker');
ok(!t('https://www.bank.example/after-logout', 'wi'), 'sister host by bare index only: refused');
ok(!t('https://elsewhere.example/', 'id'), 'a host the app does not declare: refused');
ok(!t('https://evilwww.bank.example.org/', 'id'), 'look-alike host: refused');
ok(t('https://a.b.example/', 'id', ['*://*.b.example/*']) && t('https://b.example/', 'id', ['*://*.b.example/*']), 'wildcard host');
ok(!t('https://xb.example/', 'id', ['*://*.b.example/*']), 'wildcard needs a dot');
ok(t('https://www.bank.example/', 'id', null), 'manifest not loaded: the full id decides');
ok(!t('', 'id') && !t('about:blank', 'id'), 'no page: refused');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
