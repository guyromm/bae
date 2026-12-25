// The ids half of a whole-table seed lists exactly the rows of its data half (#393/9). Usage: node tools/test-seed-pair.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, ctx, next) {   // Vite-only import.meta.glob, as in test-catalog-count.mjs
  const r = next(url, ctx);
  return url.includes('/src/') && r.source && String(r.source).includes('import.meta.glob(')
    ? { ...r, source: String(r.source).replaceAll('import.meta.glob(', '((..._a) => ({}))(') } : r;
} });
const { seedCreate, refreshSnapshotTables } = await import('../src/worker/snapshot-transfer.js');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const d = new DatabaseSync(':memory:');
d.exec(readFileSync(new URL('../sql/schema/p2p_seeds.TABLE.sql', import.meta.url), 'utf8'));
d.exec('CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE app_log (id TEXT, seen_at TEXT, imported_at TEXT)');
const db = { query: async (sql, p = []) => ({ rows: d.prepare(sql.replace(/\$\d+/g, '?')).all(...p) }) };
await refreshSnapshotTables(db);   // always registers the engine's own app_log
const add = (n) => { for (let i = 0; i < n; i++) d.prepare('INSERT INTO app_log VALUES (?,?,NULL)').run('k' + Math.random(), '2026-12-25 10:00:00'); };
const seed = (id) => d.prepare('SELECT * FROM p2p_seeds WHERE id=?').get(id);
add(10); const data = await seedCreate(db, { table: 'app_log', flavor: 'data' });
add(5); const ids = await seedCreate(db, { table: 'app_log', flavor: 'ids', pairOf: data.id });
const a = seed(data.id), b = seed(ids.id);
ok(a.max_rowid === 10 && b.max_rowid === 10, `same last row although 5 came in between (${a.max_rowid}, ${b.max_rowid})`);
ok(b.flavor === 'ids' && b.row_count === a.row_count && ids.rowCount === 10 && b.imported_at_cutoff === a.imported_at_cutoff, 'same rows and cutoff, other flavor');
ok(b.range_lo == null && !b.infohash && !b.retired_at, 'a fresh whole-table seed');
const range = await seedCreate(db, { table: 'app_log', flavor: 'data', rangeLo: 1, rangeHi: 5 });
for (const [n, id] of [['a range seed', range.id], ['a missing seed', 999]]) ok(await seedCreate(db, { table: 'app_log', flavor: 'ids', pairOf: id }).then(() => false, () => true), `${n} is refused as a pair`);
const later = await seedCreate(db, { table: 'app_log', flavor: 'ids' }); ok(seed(later.id).max_rowid === 15, 'without pairOf: the newest row, as before');
console.log(`${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
