// Bae replacing its own files (#37/18): which build it accepts (engineSelfUpdate, real SQLite + real signed git objects) and
// how it writes one (createSelfUpdate, a folder in memory). Usage: node tools/test-self-update.mjs
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { registerHooks } from 'node:module';
import { signArgs } from './test-signing.mjs';
registerHooks({ load(url, ctx, next) { const r = next(url, ctx);
  return url.includes('/src/') && r.source && String(r.source).includes('import.meta.glob(') ? { ...r, source: String(r.source).replaceAll('import.meta.glob(', '((..._a) => ({}))(') } : r; } });
globalThis.fetch = async () => ({ status: 404, ok: false, json: async () => [] });
const { engineSelfUpdate } = await import('../src/db/scraper-git.js');
let fail = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fail++; };
const TABLES = ['scraper', 'scraper_git_object', 'scraper_git_ref', 'app_commit_sig', 'app_trust', 'dev_trust', 'github_account', 'github_signing_key', '_meta', 'p2p_code_graft'];
const SCHEMA = TABLES.map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');

// 1. WHICH BUILD. alice wrote the installed engine (trusted: existing developer), bob is a stranger.
const dir = mkdtempSync(join(tmpdir(), 'self-update-'));
let clock = 1700000000; const g = (who, sign, args, input) => execFileSync('git', ['-C', dir, ...(sign ? signArgs(who) : ['-c', 'commit.gpgsign=false']), ...args], { input, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@x`, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@x`, GIT_COMMITTER_DATE: `${clock} +0000` } }).trim();
g('alice', false, ['init', '-q', '-b', 'ext-sqlite']);
const put = (f, s) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), s); };
const commit = (who, sign) => { clock += 100; put('src.js', String(clock)); g(who, false, ['add', 'src.js']); g(who, sign, ['commit', '-q', ...(sign ? ['-S'] : []), '-m', 'c']); return g(who, false, ['rev-parse', 'HEAD']); };
const V1 = commit('alice', true), V2 = commit('alice', true), VB = commit('bob', true);
const build = (who, sign, eng, text) => { const blob = g(who, false, ['hash-object', '-w', '--stdin'], text), man = g(who, false, ['hash-object', '-w', '--stdin'], '{"v":2}');
  const dist = g(who, false, ['mktree'], `100644 blob ${blob}\tapp.js\n100644 blob ${man}\tmanifest.json\n`), tree = g(who, false, ['mktree'], `040000 tree ${dist}\tdist\n`);
  return { sha: g(who, sign, ['commit-tree', ...(sign ? ['-S'] : []), tree], `b\n\nEngine-Sha: ${eng}\nBuild-Stamp: ${clock}999\n`), blob }; };
const B1 = build('alice', true, V1, 'old code'), B2 = build('alice', true, V2, 'new code'), B2u = build('alice', false, V2, 'unsigned'), B2b = build('bob', true, V2, 'by bob'), BB = build('bob', true, VB, 'all bob');
const objs = []; for (const a of readdirSync(join(dir, '.git/objects')).filter((x) => x.length === 2)) for (const b of readdirSync(join(dir, '.git/objects', a))) objs.push([a + b, readFileSync(join(dir, '.git/objects', a, b))]);
rmSync(dir, { recursive: true, force: true });
const store = async ({ engine = V2, bref = B2.sha, running = V1, change = {} } = {}) => {
  const d = new DatabaseSync(':memory:'); d.exec(SCHEMA);
  for (const [s, z] of objs) d.prepare(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES ('engine', ?, ?, ?)`).run(s, inflateSync(z).toString('latin1').split(' ')[0], change[s] || z);
  for (const [r, s] of [['refs/heads/ext-sqlite', engine], ['refs/heads/build', bref], ['HEAD', 'ref: refs/heads/ext-sqlite']]) d.prepare(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('engine', ?, ?)`).run(r, s);
  d.prepare(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES ('engine', 'engine', 'engine_', ?, 0)`).run(engine);
  d.prepare(`INSERT INTO _meta (key, value) VALUES ('running_build_sha', ?)`).run(running);
  const db = { query: async (sql, p = []) => { const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1')); if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...p) }; const r = st.run(...p); return { rows: [], affectedRows: r.changes }; } };
  const { engineUpdateTrust } = await import('../src/db/app-developers.js'); await engineUpdateTrust(db, [V1], [V1]);   // alice becomes the existing developer, as on a real install
  return db;
};
const STAMP = 1700000150 * 1000;   // the running build was made between V1 and V2
const ask = async (o, stamp = STAMP) => engineSelfUpdate(await store(o), stamp).catch((e) => ({ ready: false, why: 'ERR ' + e.message }));
let r = await ask(); ok(r.ready && r.sha === V2 && r.files.map((f) => f.path).join() === 'app.js,manifest.json' && Buffer.from(r.files[0].hex, 'hex').toString() === 'new code', `a newer signed build is taken (${r.why || 'ready'})`);
r = await ask({ running: V2 }); ok(!r.ready && r.why === 'current', 'the running version is not installed again');
r = await ask({ engine: V1, bref: B1.sha, running: V2 }, 1900000000000); ok(!r.ready && /older/.test(r.why), 'an engine older than the running one is never installed');
r = await ask({}, 1900000000000); ok(r.ready, 'one merged while the running one was still building is newer all the same');
r = await ask({ bref: B2u.sha }); ok(!r.ready && /signed/.test(r.why), 'an unsigned build is refused');
r = await ask({ bref: B2b.sha }); ok(!r.ready && /signed/.test(r.why), "a stranger's build of our engine is refused");
r = await ask({ engine: VB, bref: BB.sha }); ok(!r.ready && /signed/.test(r.why), "a stranger's engine is refused");
r = await ask({ engine: V2, bref: BB.sha }); ok(!r.ready && /arrived/.test(r.why), 'a build of another engine is not used');
r = await ask({ change: { [B2.blob]: deflateSync(Buffer.from('blob 8\0evilcode')) } }); ok(!r.ready && /damaged/.test(r.why), `a changed file under a signed build is refused (${r.why})`);

// 2. HOW IT IS WRITTEN
const { createSelfUpdate, safePath, writeOrder } = await import('../src/background/self-update.js');
ok(!safePath('../x') && !safePath('a/../../x') && !safePath('/etc/x') && !safePath('a\\b') && !safePath('') && safePath('assets/a-B_1.wasm'), 'names that leave the folder are refused');
ok(writeOrder(['manifest.json', 'build-stamp.txt', 'old.js', 'new.js'], new Set(['old.js'])).join() === 'new.js,old.js,manifest.json,build-stamp.txt', 'new names first, manifest and stamp last');
const E = (o) => Object.entries(o).map(([path, t]) => ({ path, hex: Buffer.from(t).toString('hex') }));
async function world({ permission: permission0 = 'granted', tabs = [], focused = [], build: b, disk = {}, userRound = 0, failAt = null } = {}) {
  const files = { 'files.json': JSON.stringify({ files: ['old.js', 'same.js'] }), 'old.js': 'o', 'same.js': 's', 'manifest.json': 'm1', 'bootstrap.json': 'MINE', 'build-stamp.txt': '100', ...disk }, order = [], st = {}, log = []; let permission = permission0, reloads = 0, running = 'v1'; const opened = [];
  const dirAt = (pre) => ({ queryPermission: async () => permission, getDirectoryHandle: async (n) => dirAt(pre + n + '/'), removeEntry: async (n) => { delete files[pre + n]; },
    getFileHandle: async (n, o) => { const p = pre + n; if (!o?.create && !(p in files)) throw new Error('NotFound'); return { getFile: async () => ({ text: async () => files[p] }), createWritable: async () => { let v; return { write: async (x) => { if (failAt === p) throw new Error('disk full'); v = Buffer.from(x).toString(); }, close: async () => { files[p] = v; order.push(p); }, abort: async () => {} }; } }; } });
  const dir = dirAt('');
  globalThis.indexedDB = { open: () => { const q = {}; setTimeout(() => { q.result = { close() {}, transaction: () => ({ objectStore: () => ({ get: () => { const x = { result: permission === 'none' ? undefined : dir }; setTimeout(() => x.onsuccess()); return x; } }) }) }; q.onsuccess(); }); return q; } };
  globalThis.fetch = async () => ({ ok: true, text: async () => '100' });
  globalThis.chrome = { runtime: { getURL: (p) => 'x://' + p }, storage: { local: { get: async (k) => ({ [k]: st[k] }), set: async (o) => Object.assign(st, structuredClone(o)) } }, tabs: { query: async () => tabs, create: async (o) => { opened.push(o); } }, windows: { getAll: async () => [1, 2].map((id) => ({ id, focused: focused.includes(id) })) } };
  const su = createSelfUpdate({ log: (l, m) => log.push(m), reload: async () => { reloads++; }, call: async (m) => (m.type === 'scraper:engine-self-update' ? (b || { ready: false, why: 'current' }) : { rows: /user_round_ms/.test(m.sql) ? [{ t: userRound }] : [{ value: running }] }) });
  return { su, files, order, st, log, get reloads() { return reloads; }, get opened() { return opened; }, now: (v, p) => { running = v; if (p) permission = p; } };
}
const nb = { ready: true, sha: 'v2', from: 'v1', files: E({ 'files.json': '{"files":["same.js","a/new.js"]}', 'same.js': 's2', 'a/new.js': 'n', 'manifest.json': 'm2', 'build-stamp.txt': '200', 'bootstrap.json': 'THEIRS' }) };
let w = await world({ build: nb }); r = await w.su.check();
ok(r.state === 'written' && w.reloads === 1 && w.files['a/new.js'] === 'n' && w.files['manifest.json'] === 'm2' && w.order.at(-1) === 'build-stamp.txt', 'written and reloaded, the stamp last');
ok(w.files['bootstrap.json'] === 'MINE', "the install's own bootstrap.json is kept"); ok(w.files['old.js'] === 'o', 'files of the old version stay until the new one runs');
w.now('v2'); await w.su.started(); ok(!('old.js' in w.files) && w.files['same.js'] === 's2' && w.st.self_update.state === 'done', 'then only the old ones go');
const HOUR = 3600000, D = { url: 'x://src/dashboard-host/host.html#/?app=a&tab=b', windowId: 1, active: true };
w = await world({ build: nb, tabs: [D], focused: [1] }); await w.su.check(true); w.now('v2'); await w.su.started(); ok(w.opened.length === 1 && w.opened[0].url === D.url && w.opened[0].active, 'after "Update now" the dashboard opens again on the same screen');
w = await world({ build: nb, tabs: [{ ...D, lastAccessed: Date.now() - 3 * HOUR }], focused: [1] }); r = await w.su.check(); ok(r.state === 'waiting' && !w.order.length, 'a dashboard in front for hours is still in use');
w.st.self_update.waitSince = Date.now() - 25 * HOUR; r = await w.su.check(); ok(r.state === 'written', '... but holds an update back for a day at most');
w = await world({ build: nb, tabs: [{ ...D, lastAccessed: Date.now() - 3 * HOUR }, { ...D, active: false, lastAccessed: 1 }], focused: [2] }); r = await w.su.check(); w.now('v2'); await w.su.started(); ok(r.state === 'written' && w.opened.length === 2, 'dashboards left open in the background come back too');
w = await world({ build: nb, userRound: Date.now() - 60000 }); await w.su.check(); w.st.self_update.waitSince = 1; r = await w.su.check(); ok(r.state === 'waiting', 'a round is never cut off, however long the wait');
w = await world({ build: nb }); await w.su.check(); w.now('v2', 'prompt'); await w.su.started(); ok(w.st.self_update.state === 'done' && w.st.self_update.stale.includes('old.js') && 'old.js' in w.files, 'old files it may not remove yet are remembered');
w = await world({ build: nb, permission: 'prompt' }); r = await w.su.check(); ok(r.state === 'prompt' && !w.order.length, 'nothing is written without the permission');
w = await world({ build: nb, permission: 'none' }); r = await w.su.check(); ok(r.state === 'none' && !w.order.length && !w.reloads, 'an install without a picked folder does nothing');
w = await world({ build: nb, tabs: [{ lastAccessed: Date.now() }] }); r = await w.su.check(); ok(r.state === 'waiting' && !w.order.length, 'it waits while the dashboard is in use'); r = await w.su.check(true); ok(r.state === 'written', '... unless the user presses the button');
w = await world({ build: nb, userRound: Date.now() - 60000 }); r = await w.su.check(); ok(r.state === 'waiting', "it waits for a round in the user's own tab");
w = await world({ build: nb, failAt: 'manifest.json' }); r = await w.su.check(); ok(r.state === 'error' && !w.reloads && w.files['manifest.json'] === 'm1' && w.files['old.js'] === 'o', `a failed write reloads nothing (${r.why})`);
await w.su.check(); await w.su.check(); r = await w.su.check(); ok(r.state === 'failed', 'and it is not tried for ever');
w = await world({ build: { ...nb, files: [...nb.files, ...E({ '../out.js': 'x' })] } }); r = await w.su.check(); ok(r.state === 'error' && !w.order.length, 'a build with a bad name writes nothing');
console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
