// What an install is sent (exportBundlePlan, public line): exactly the objects git counts for that head, plus the build of
// that head, and working it out never reads a file's contents (#37/16/1). Usage: node tools/test-export-plan.mjs [<git repo> <ref>]
// With a repo it also prints the time on that repo's real history.
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) { const r = next(url, ctx);
  return url.includes('/src/') && r.source && String(r.source).includes('import.meta.glob(') ? { ...r, source: String(r.source).replaceAll('import.meta.glob(', '((..._a) => ({}))(') } : r; } });
const { exportBundlePlan } = await import('../src/db/scraper-git.js');
let fail = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fail++; };
const SCHEMA = ['scraper', 'scraper_git_object', 'scraper_git_ref', 'p2p_code_graft', 'app_private', '_meta'].map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');

function store(repo, heads) {   // heads: { ref: sha }; every object of the repo goes in, as a store holds them
  const git = (a, input) => execFileSync('git', ['-C', repo, ...a], { input, maxBuffer: 4e9 }), d = new DatabaseSync(':memory:'); d.exec(SCHEMA);
  const shas = git(['rev-list', '--objects', '--no-object-names', ...Object.values(heads)]).toString().trim().split('\n'), raw = git(['cat-file', '--batch'], shas.join('\n') + '\n');
  const ins = d.prepare(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES ('engine', ?, ?, ?)`); let at = 0; d.exec('BEGIN');
  while (at < raw.length) { const nl = raw.indexOf(10, at), [sha, type, size] = raw.subarray(at, nl).toString().split(' '), end = nl + 1 + Number(size);
    ins.run(sha, type, deflateSync(Buffer.concat([Buffer.from(`${type} ${size}\0`), raw.subarray(nl + 1, end)]), { level: 1 })); at = end + 1; }
  d.exec('COMMIT');
  for (const [r, s] of Object.entries(heads)) d.prepare(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('engine', ?, ?)`).run(r, s);
  d.prepare(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES ('engine', 'engine', 'engine_', ?, 0)`).run(heads['refs/heads/ext-sqlite']);
  const read = { file: 0, bytes: 0 };
  return { read, query: async (sql, p = []) => { const rows = d.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...p);
    if (/hex\(content\)/.test(sql)) for (const r of rows) { read.bytes += r.hex.length / 2; if (r.sha && d.prepare('SELECT type FROM scraper_git_object WHERE sha = ?').get(r.sha).type === 'blob') read.file++; }
    return { rows }; } };
}
const dir = mkdtempSync(join(tmpdir(), 'export-plan-'));
try {
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@x', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  const put = (f, s) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), s); g('add', '-A'); };
  g('init', '-q', '-b', 'ext-sqlite'); put('src/a.js', 'one'); g('commit', '-qm', '1'); put('src/deep/b.js', 'two'); g('commit', '-qm', '2'); put('src/a.js', 'three'); g('commit', '-qm', '3');
  const head = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'other'); put('secret.js', 'not on the public line'); g('commit', '-qm', 'other'); const other = g('rev-parse', 'HEAD');
  g('checkout', '-q', '--orphan', 'build'); g('rm', '-rqf', '.'); put('dist/old.js', 'old build'); g('commit', '-qm', `old\n\nEngine-Sha: ${'0'.repeat(40)}`);
  put('dist/new.js', 'new build'); g('commit', '-qm', `new\n\nEngine-Sha: ${head}`); const build = g('rev-parse', 'HEAD');
  const db = store(dir, { 'refs/heads/ext-sqlite': head, 'refs/heads/build': build, 'refs/heads/other': other });
  const plan = await exportBundlePlan(db, 'engine', [], { publicOnly: true }), sent = plan.parts.flat().sort();
  const want = [...new Set([...g('rev-list', '--objects', '--no-object-names', head).split('\n'), build, ...g('ls-tree', '-rt', '--format=%(objectname)', build).split('\n'), g('rev-parse', build + '^{tree}')])].sort();
  ok(sent.join() === want.join(), `sent = the head's history and its build: ${sent.length} of ${want.length} objects`);
  ok(!sent.includes(other) && !sent.includes(g('rev-parse', other + ':secret.js')), 'another branch stays out');
  ok(db.read.file === 0, `file contents read: ${db.read.file}`);
  const some = sent.slice(0, 4), rest = await exportBundlePlan(db, 'engine', some, { publicOnly: true });
  ok(rest.parts.flat().length === sent.length - 4, 'what the asker holds is not sent again');
  // A big store over a connection that dies after one part each time: every reconnect must get further, to the end.
  const sizes = [...Array(60).keys()].map((i) => (i % 10 === 0 ? 1.5e6 : 60000)), id = (i) => String(i).padStart(40, '0');
  const big = { query: async (sql) => ({ rows: /length\(content\)/.test(sql) ? sizes.map((n, i) => ({ sha: id(i), n })) : /FROM scraper_git_ref/.test(sql) ? [] : (await db.query(sql.replaceAll('$1', "'engine'"))).rows }) };
  const p1 = await exportBundlePlan(big, 'engine', []), bytes = (p) => p.reduce((a, s) => a + sizes[Number(s)], 0);
  ok(p1.parts.slice(0, 8).every((p) => bytes(p) <= 262144), `the first 8 parts are small: ${p1.parts.map((p) => Math.round(bytes(p) / 1000)).join(' ')} KB`);
  ok(new Set(p1.parts.flat()).size === 60 && p1.parts.flat().length === 60 && p1.parts.every((p) => p.length === 1 || bytes(p) <= 4 * 1024 * 1024), 'every object once, no part over 4 MB');
  const have = []; let rounds = 0;
  while (have.length < 60 && rounds < 99) { have.push(...(await exportBundlePlan(big, 'engine', have)).parts[0]); rounds++; }
  ok(have.length === 60, `one part per connection still finishes: ${rounds} connections`);
} finally { rmSync(dir, { recursive: true, force: true }); }
if (process.argv[2]) { const s = execFileSync('git', ['-C', process.argv[2], 'rev-parse', process.argv[3]], { encoding: 'utf8' }).trim(), db = store(process.argv[2], { 'refs/heads/ext-sqlite': s }), t = Date.now();
  const p = await exportBundlePlan(db, 'engine', [], { publicOnly: true }); console.log(`${p.parts.flat().length} objects, ${(p.missingBytes / 1e6).toFixed(0)} MB to send: ${Date.now() - t} ms, ${(db.read.bytes / 1e6).toFixed(1)} MB read`); }
process.exit(fail ? 1 : 0);
