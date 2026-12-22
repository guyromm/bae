// checkoutScraper reads one version's objects only (loadVersion, 12-22): its files must equal git's own for every app, and
// it must not read objects of other versions. Real SQLite (node:sqlite), real app repos (apps/*, or the paths given).
// Usage: node tools/test-checkout-version.mjs [repo ...]
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source && String(r.source).includes('import.meta.glob(')) return { ...r, source: String(r.source).replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  return r;
} });
const { checkoutScraper } = await import('../src/db/scraper-git.js');
const git = (dir, args, input) => execFileSync('git', ['-C', dir, ...args], { input, maxBuffer: 1 << 30 });
const repos = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync('apps').map((a) => `apps/${a}`).filter((d) => existsSync(`${d}/.git`));
const schema = ['scraper', 'scraper_git_object', 'scraper_git_ref'].map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');
let bad = 0;
for (const dir of repos) {
  const d = new DatabaseSync(':memory:'); d.exec(schema); d.exec('PRAGMA foreign_keys=OFF');
  const slug = dir.replace(/\/$/, '').split('/').pop(), head = git(dir, ['rev-parse', 'HEAD']).toString().trim();
  // the last 3 versions' objects, so other versions are there to be (wrongly) read
  const shas = [...new Set(git(dir, ['rev-list', '--objects', '-n', '3', 'HEAD']).toString().split('\n').map((l) => l.split(' ')[0]).filter(Boolean))];
  const out = git(dir, ['cat-file', '--batch'], shas.join('\n') + '\n'); let p = 0;
  const ins = d.prepare('INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES (?,?,?,?)');
  d.exec('BEGIN');
  while (p < out.length) {
    const nl = out.indexOf(10, p), [sha, type, size] = out.subarray(p, nl).toString().split(' '), n = Number(size), body = out.subarray(nl + 1, nl + 1 + n);
    ins.run(slug, sha, type, deflateSync(Buffer.concat([Buffer.from(`${type} ${n}\0`), body]))); p = nl + 1 + n + 1;
  }
  d.exec('COMMIT');
  d.prepare('INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha) VALUES (?,?,?,?)').run(slug, slug, 't_', head);
  let read = 0;
  const db = { query: async (sql, params = []) => { const rows = d.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...params); if (/content/.test(sql)) read += rows.length; return { rows }; } };
  const want = git(dir, ['ls-tree', '-r', '-z', 'HEAD']).toString().split('\0').filter(Boolean).map((l) => { const [m, path] = l.split('\t'); const [mode, , sha] = m.split(' '); return { mode, sha, path }; }).filter((x) => x.mode !== '160000');
  const needed = new Set([head, git(dir, ['rev-parse', 'HEAD^{tree}']).toString().trim(), ...git(dir, ['ls-tree', '-r', '-t', 'HEAD']).toString().split('\n').filter(Boolean).map((l) => l.split(/\s+/)[2])]);
  try {
    const t = Date.now(), co = await checkoutScraper(db, slug), ms = Date.now() - t;
    const { createHash } = await import('node:crypto');
    const diff = want.filter((w) => { const f = co.files.get(w.path); return !f || createHash('sha1').update(`blob ${f.length}\0`).update(f).digest('hex') !== w.sha; });
    const ok = co.sha === head && co.files.size === want.length && !diff.length && read <= needed.size;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${slug}: ${co.files.size}/${want.length} files, ${diff.length} differ, ${read} of ${shas.length} objects read, ${ms} ms`);
  } catch (e) { bad++; console.log(`FAIL ${slug}: ${e.message}`); }
}
console.log(bad ? `${bad} FAILED` : `all ${repos.length} ok`); process.exit(bad ? 1 : 0);
