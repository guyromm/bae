// The checkout cache holds every enabled app (#1586): going over more apps than the old 8 entries a second time reads no
// git object; a new installed version is read; past the byte limit the least recently used goes, the newest stays.
// Usage: node tools/test-checkout-cache.mjs
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { registerHooks } from 'node:module';
import assert from 'node:assert';
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source && String(r.source).includes('import.meta.glob(')) return { ...r, source: String(r.source).replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  return r;
} });
const { checkoutScraper, CO_CACHE_MAX_BYTES } = await import('../src/db/scraper-git.js');
const d = new DatabaseSync(':memory:');
d.exec(['scraper', 'scraper_git_object', 'scraper_git_ref'].map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n')); d.exec('PRAGMA foreign_keys=OFF');
let read = 0;
const db = { query: async (sql, params = []) => { const rows = d.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...params); if (/content/.test(sql)) read += rows.length; return { rows }; } };
const put = (slug, type, body) => {
  const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]), sha = createHash('sha1').update(raw).digest('hex');
  d.prepare('INSERT OR IGNORE INTO scraper_git_object (scraper_id, sha, type, content) VALUES (?,?,?,?)').run(slug, sha, type, deflateSync(raw)); return sha;
};
const install = (slug, text) => {
  const blob = put(slug, 'blob', Buffer.from(text));
  const tree = put(slug, 'tree', Buffer.concat([Buffer.from('100644 manifest.json\0'), Buffer.from(blob, 'hex')]));
  const sha = put(slug, 'commit', Buffer.from(`tree ${tree}\nauthor a <a@a> 1 +0000\ncommitter a <a@a> 1 +0000\n\nx\n`));
  d.prepare('INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha) VALUES (?1,?1,?2,?3) ON CONFLICT(id) DO UPDATE SET installed_sha=excluded.installed_sha').run(slug, slug + '_', sha); return sha;
};
const reads = async (slug, oid) => { const n = read; const r = await checkoutScraper(db, slug, oid); return { n: read - n, r }; };
const apps = Array.from({ length: 60 }, (_, i) => `app${i}`), shas = apps.map((a) => install(a, JSON.stringify({ scraperId: a, v: 1 })));
for (const a of apps) assert.equal((await reads(a)).n, 3);
for (const a of apps) assert.equal((await reads(a)).n, 0, `${a} read again`);
console.log('ok   60 apps in turn, twice: the second time reads nothing');
install('app5', JSON.stringify({ scraperId: 'app5', v: 2 }));
let x = await reads('app5'); assert.ok(x.n > 0); assert.equal(x.r.manifest.v, 2);
x = await reads('app5', shas[5]); assert.equal(x.r.manifest.v, 1); assert.equal((await reads('app5')).r.manifest.v, 2);
console.log('ok   a new version is read and given; the old one only when asked for');
const big = Math.floor(CO_CACHE_MAX_BYTES * 0.6), blobOf = (c) => JSON.stringify({ c, f: c.repeat(big) });
install('big1', blobOf('a')); install('big2', blobOf('b'));
await reads('big1'); await reads('app7'); await reads('big2');
assert.equal((await reads('big2')).n, 0); assert.equal((await reads('app7')).n, 0, 'used after big1, kept');
assert.ok((await reads('big1')).n > 0, 'over the limit: the older big one went');
console.log('ok   past the byte limit the least recently used goes, the newest stays');
