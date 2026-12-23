// chunk-covered.mjs and the verdict's 'covered' state (#188/2). node tools/test-chunk-covered.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
const D = new URL('.', import.meta.url).pathname, T = mkdtempSync(tmpdir() + '/chunk-covered-');
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
const base = { missing: {}, corrupt: [], done: true, finished: ago(2) };
writeFileSync(T + '/s.json', JSON.stringify({ good: base, old: { ...base, finished: ago(15) }, part: { ...base, done: false, finished: undefined },
  miss: { ...base, missing: { ix: 3 } }, bad: { ...base, corrupt: [{ lo: 1 }] }, future: { ...base, finished: ago(-1) } }));
let fail = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fail++; };
const cov = (t, f = 's.json') => spawnSync(process.execPath, [D + 'chunk-covered.mjs', T + '/' + f, t, '14'], { encoding: 'utf8' });
ok(cov('good').status === 0 && cov('good').stdout.trim() === base.finished, 'clean, 2 days old: covered');
for (const t of ['old', 'part', 'miss', 'bad', 'future', 'unknown']) ok(cov(t).status === 1 && !cov(t).stdout, `${t}: not covered`);
ok(cov('good', 'none.json').status === 1, 'no state file: not covered');
const verdict = (lines) => { writeFileSync(T + '/l.log', lines.map((x) => 'result: ' + JSON.stringify(x)).join('\n') + '\n'); writeFileSync(T + '/r.json', '[]');
  return spawnSync(process.execPath, [D + 'quick-check-verdict.mjs', T + '/l.log', T + '/r.json', '__corrupt$', 'extra'], { encoding: 'utf8' }); };
const C = { target: 'big', state: 'covered', finished: '2026-12-22T02:46:51Z' }, R = { target: 'r', state: 'done', result: ['ok'] };
let v = verdict([R, C]); ok(v.status === 0 && /already checked in pieces: big \(2026-12-22\)/.test(v.stdout), 'covered + ok: ok, and named');
v = verdict([R, C, { target: 'x', state: 'capped', after_s: 1800 }]); ok(v.status === 1, 'covered + capped: still NOT ok');
process.exit(fail ? 1 : 0);
