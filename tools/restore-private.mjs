#!/usr/bin/env node
// Restores tools/backup-private.mjs's file into a NEW SQLite file (never the live DB):
//   age -d -i <private key file> private.jsonl.zst.age | zstd -dc | node tools/restore-private.mjs <new.sqlite>
// Fails unless the file is whole (its last line) and every table holds the rows it lists. From there, copy the rows a
// reinstalled app misses: its own schema creates the tables; keep the ids, INSERT OR IGNORE.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const file = process.argv[2];
if (!file || existsSync(file)) { console.error('usage: … | restore-private.mjs <new.sqlite> (the file must not exist yet)'); process.exit(1); }
const db = new DatabaseSync(file);
const id = (s) => `"${String(s).replace(/"/g, '""')}"`;
const later = [], ins = new Map(), counts = {};
let end = null;
db.exec('BEGIN');
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line) continue;
  const o = JSON.parse(line);
  if (o.schema) { if (o.schema.type === 'table') { db.exec(o.schema.sql); counts[o.schema.name] = 0; } else later.push(o.schema.sql); continue; }
  if (o.end) { end = o.end; continue; }
  const cols = Object.keys(o.row), key = o.t + '|' + cols.join();
  if (!ins.has(key)) ins.set(key, db.prepare(`INSERT INTO ${id(o.t)} (rowid, ${cols.map(id).join(', ')}) VALUES (?${', ?'.repeat(cols.length)})`));
  ins.get(key).run(o.id, ...cols.map((c) => { const v = o.row[c]; return typeof v === 'boolean' ? Number(v) : v; }));
  counts[o.t]++;
}
for (const s of later) db.exec(s);
db.exec('COMMIT');
const rows = Object.values(counts).reduce((a, b) => a + b, 0);
if (!end || end.rows !== rows || end.tables !== Object.keys(counts).length) { console.error(`NOT WHOLE: ${rows} rows in ${Object.keys(counts).length} tables, the file says ${JSON.stringify(end)}`); process.exit(2); }
console.log(`OK: ${Object.keys(counts).length} tables, ${rows} rows`);
