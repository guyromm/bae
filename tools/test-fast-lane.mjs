// The fast lane (#1252/9): one export's table is written and pushed every few minutes; the full pass keeps its tick, its other
// tables and its later steps. Runs the real pass on a small database.
// Usage: node --experimental-test-module-mocks tools/test-fast-lane.mjs
import { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
let bad = 0; const ok = (c, t) => { console.log(c ? 'ok  ' : 'FAIL', t); if (!c) bad++; };
const { fastMinutes, dueFast, fastTurn } = await import('../src/shared/fast-lane.js');

// 1. Which remotes, when
ok(fastMinutes({ push_options: '{"fast_minutes":2}' }) === 2 && !fastMinutes({ push_options: null }) && !fastMinutes({ push_options: '{"fast_minutes":0}' })
   && !fastMinutes({ push_options: '{"fast_minutes":45}' }) && !fastMinutes({ push_options: 'x' }), 'only a whole setting from 1 to 29 minutes counts');
const R = [{ id: 9, snapshot_table: 'app_a', push_options: '{"fast_minutes":2}' }, { id: 5, snapshot_table: 'app_a', push_options: '{"fast_minutes":2}' }];
const T = 1e12;
ok(dueFast(R, { 9: T - 60e3, 5: T - 119e3 }, T).map((r) => r.id).join() === '5', 'due after its minutes, not before (a second early is fine)');
const turn = async (over = {}, last = {}) => { const m = []; const out = await fastTurn(async (x) => { m.push(x); if (x.type === 'db:query') return { rows: over.rows || R }; if (x.type === 'snap:run') return over.pass || { ok: true }; return over.push || { ok: true }; }, last, T); return { m, out }; };
let t = await turn();
ok(t.m.filter((x) => x.type === 'snap:run').length === 1 && t.m[1].only.join() === 'app_a' && t.m.filter((x) => x.type === 'sync:push-run' && x.light).map((x) => x.remoteId).join() === '9,5' && t.out[9] === T, 'one pass for the shared table, then each push');
t = await turn({ pass: { ok: false, skipped: 'already-running' } });
ok(t.m.length === 2 && !t.out[9], 'the full pass is running: no push, tried again next minute');
t = await turn({ push: { ok: true, skipped: true } }); ok(!t.out[9], 'another push is running: tried again next minute');
t = await turn({ rows: [] }); ok(t.m.length === 1, 'nobody asks for it: one small query and nothing else');

// 2. The real pass
const d = new DatabaseSync(':memory:');
for (const n of ['r', '_meta', 'snapshot_run_history', 'scraper', 'sync_remote']) d.exec(readFileSync(new URL(`../sql/schema/${n}.TABLE.sql`, import.meta.url), 'utf8'));
for (const x of ['a', 'b']) d.exec(`CREATE VIEW app_${x}_v AS SELECT id AS req_id, ts AS seen_at, v AS token FROM r WHERE url = '${x}'; CREATE TABLE app_${x} (req_id INTEGER, seen_at TEXT, token TEXT, import_source TEXT DEFAULT 'local'); CREATE UNIQUE INDEX app_${x}_u ON app_${x} (token, seen_at);`);
mock.module('../src/worker/scraper-runtime.js', { namedExports: { enabledScraperRuntimes: async () => [{ slug: 'app', installedSha: null, manifest: { tablePrefix: 'app_', snapshotMap: [{ view: 'a_v', table: 'a' }, { view: 'b_v', table: 'b' }] } }] } });
const { initScheduler, runSnapshotNow } = await import('../src/worker/scheduler.js');
let slow = 0;
const db = { query: async (sql, p = []) => { if (slow && /INSERT INTO "?app_a/.test(sql)) await new Promise((r) => setTimeout(r, slow)); const o = {}; for (const i of new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => +m[1]))) o[`p${i}`] = p[i - 1] ?? null; const st = d.prepare(sql.replace(/\$(\d+)/g, ':p$1')); return { rows: st.all(o), fields: st.columns().map((c) => ({ name: c.name })) }; }, exec: async (s) => d.exec(s) };
initScheduler(db, () => {});
const cap = (u, n) => { for (let i = 0; i < n; i++) d.prepare(`INSERT INTO r (url, v, ts, method) VALUES (?, ?, datetime('now'), 'GET')`).run(u, `${u}${Math.random()}`); };
const n = (x) => d.prepare(`SELECT COUNT(*) c FROM ${x}`).get().c;
cap('a', 3); cap('b', 4);
let r = await runSnapshotNow({ only: ['app_a'] });
ok(!r.error && n('app_a') === 3 && n('app_b') === 0 && n('snapshot_run_history') === 0, `a fast turn writes its own table only: ${n('app_a')}, ${n('app_b')}, history ${n('snapshot_run_history')} ${r.error || ''}`);
cap('a', 2); slow = 150;
const yieldLock = () => new Promise((x) => setTimeout(x, 0));
const [f, full] = await Promise.all([runSnapshotNow({ only: ['app_a'], yieldLock }), runSnapshotNow({ yieldLock })]);
ok(!f.skipped && !full.skipped && !full.error && n('app_a') === 5 && n('app_b') === 4 && n('snapshot_run_history') === 1, `the full pass waits for the turn and still runs: ${n('app_a')}, ${n('app_b')}, history ${n('snapshot_run_history')} ${full.error || full.skipped || ''}`);
cap('a', 1);
const [, f2] = await Promise.all([runSnapshotNow({ yieldLock }), runSnapshotNow({ only: ['app_a'], yieldLock })]);
ok(f2.skipped === 'already-running', 'a fast turn gives way to a full pass');
process.exit(bad ? 1 : 0);
