// A new export remote sends every row of a table that is still being filled during its first tick (#1418: 28 of 61 were sent,
// the rest counted as history). Usage: node tools/test-sync-push-new-remote.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { init, runSyncPush } from '../src/offscreen/sync-push.js';
const d = new DatabaseSync(':memory:');
for (const t of ['sync_remote', 'sync_remote_state', '_meta']) d.exec(readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8'));
d.exec(`CREATE TABLE t_snapshot (url TEXT, seen_at TEXT); CREATE UNIQUE INDEX t_uidx ON t_snapshot (url, seen_at);
  INSERT INTO sync_remote (id, name, login_url, email, password, post_url, snapshot_table, push_options) VALUES (1, 't', '', '', '', 'http://x/t', 't_snapshot', '{"every_sighting":true}');`);
const have = new Set(d.prepare('SELECT name FROM pragma_table_info(?)').all('sync_remote_state').map((r) => r.name));
for (const c of ['late_rowid', 'late_backfill_until']) if (!have.has(c)) d.exec(`ALTER TABLE sync_remote_state ADD COLUMN ${c} INTEGER`);
d.exec(`INSERT INTO sync_remote_state (remote_id, jwt) VALUES (1, 'a.e30.b')`);
const put = (a, b) => { for (let i = a; i <= b; i++) d.prepare('INSERT INTO t_snapshot VALUES (?, ?)').run(`u${i}`, '2026-12-25 11:08:59'); };
// ?N keeps a parameter's own number, whatever its place in the text; unused ones are dropped.
const run = (sql, p = []) => { const n = [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => +m[1]))], o = {}; for (const i of n) o[`p${i}`] = p[i - 1] ?? null; return d.prepare(sql.replace(/\$(\d+)/g, ':p$1')).all(o); };
init(async (sql, p) => ({ rows: run(sql, p) }), async (_t, { sql, params }) => { run(sql, params); return {}; });
const got = []; let first = true;
globalThis.fetch = async (_u, { body }) => { for (const r of JSON.parse(body)) got.push(r.url); if (first) { first = false; put(28, 61); } return { ok: true, status: 201, text: async () => '' }; };
put(1, 27);
for (let i = 0; i < 3; i++) { const r = await runSyncPush(); if (r.remotes?.[0]?.error) console.log(r.remotes[0]); }
const n = new Set(got).size, st = d.prepare('SELECT late_rowid, last_error FROM sync_remote_state').get();
const ok = n === 61 && got.length === 61 && st.late_rowid === 61 && !st.last_error;
console.log(ok ? 'ok  ' : 'FAIL', `${n} of 61 rows sent, ${got.length} sends`, st);
process.exit(ok ? 0 : 1);
