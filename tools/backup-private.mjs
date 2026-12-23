#!/usr/bin/env node
// Nightly backup of the PRIVATE apps' tables (app_private), all of them, whole, into ONE age-encrypted file:
//   node tools/backup-private.mjs <outDir>      -> <outDir>/private.jsonl.zst.age + private.summary.json (row counts)
// Why (#1158/1, the maintainer 12-23): the readable snapshot files left the host unencrypted, and a private app's other
// tables (its own raw captures, choices, imported rows) were in no backup at all. tools/daily-backup.sh runs this first;
// the tables are then left out of the readable dump (BACKUP_SKIP_PRIVATE=1 in backup-snapshots.mjs).
// Encrypted to the same public keys as the instance secrets (tools/offsite-backup.sh): offsiteSecretsRecipient (a file)
// and offsiteRecoveryRecipient (a key). The readable rows go straight into zstd | age and never touch the disk.
// Restore: tools/restore-private.mjs. Exit: 0 ok, 4 no recipient or age missing (nothing written), other = failed.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2];
if (!outDir) { console.error('usage: backup-private.mjs <outDir>'); process.exit(1); }
let cfg = {}; try { cfg = JSON.parse(readFileSync(join(ROOT, '.dev-instance.json'), 'utf8')); } catch {}
const keyFile = process.env.OFFSITE_SECRETS_RECIPIENT || cfg.offsiteSecretsRecipient || join(homedir(), '.config/scraper-engine-offsite/secrets-age.pub');
const recovery = process.env.OFFSITE_RECOVERY_RECIPIENT || cfg.offsiteRecoveryRecipient;
const args = [];
if (existsSync(keyFile)) args.push('-R', keyFile);
if (recovery) args.push('-r', recovery);
if (!args.length || spawnSync('age', ['--version']).status !== 0) { console.error('no age recipient configured (or age is not installed): private tables NOT backed up'); process.exit(4); }

const q = (sql) => {
  const o = execFileSync('node', [join(ROOT, 'tools/db.mjs'), '--json', sql], { encoding: 'utf8', timeout: 90000, maxBuffer: 1 << 30 });
  return JSON.parse(o.slice(o.indexOf('[')));
};
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const id = (s) => `"${String(s).replace(/"/g, '""')}"`;
// Rows per read: starts small (a raw capture can be large) and grows while the reads stay under 1 MB.
const PAGE_MIN = 50, PAGE_MAX = 2000, PAGE_BYTES = 1e6;

const prefixes = q(`SELECT prefix FROM app_private ORDER BY prefix`).map((r) => r.prefix).filter(Boolean);
const own = (n) => prefixes.some((p) => n.startsWith(p));
const objects = q(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC, name`).filter((o) => own(o.tbl_name));
const tables = objects.filter((o) => o.type === 'table');

mkdirSync(outDir, { recursive: true });
const out = join(outDir, 'private.jsonl.zst.age'), tmp = `${out}.part`;
const zstd = spawn('zstd', ['-q', '-c'], { stdio: ['pipe', 'pipe', 'inherit'] });
const age = spawn('age', args, { stdio: ['pipe', 'pipe', 'inherit'] });
const file = createWriteStream(tmp, { mode: 0o600 });
zstd.stdout.pipe(age.stdin); age.stdout.pipe(file);
const ended = Promise.all([once(zstd, 'exit'), once(age, 'exit'), once(file, 'finish')]);
const write = async (o) => { if (!zstd.stdin.write(JSON.stringify(o) + '\n')) await once(zstd.stdin, 'drain'); };

const counts = {};
// One read for all tables (each read queues behind capture on the one connection). Every table is bounded by its highest
// rowid now: rows written while this runs belong to the next night.
const span = new Map();
try {
  for (const o of objects) await write({ schema: { type: o.type, name: o.name, sql: o.sql } });
  if (tables.length) {
    const blobs = q(tables.map((o) => `SELECT ${lit(o.name)} AS t, name FROM pragma_table_info(${lit(o.name)}) WHERE upper(type) LIKE '%BLOB%'`).join(' UNION ALL '));
    if (blobs.length) throw new Error(`${blobs[0].t} has a BLOB column, which JSON lines cannot hold`);
    for (const r of q(tables.map((o) => `SELECT ${lit(o.name)} AS t, COALESCE(MAX(rowid), 0) AS m, COUNT(*) AS n FROM ${id(o.name)}`).join(' UNION ALL '))) span.set(r.t, { m: Number(r.m), n: Number(r.n) });
  }
  for (const { name: t } of tables) {
    const { m: max, n: want } = span.get(t);
    if (!want) { counts[t] = 0; continue; }
    let last = null, n = 0, page = PAGE_MIN;
    for (;;) {
      const rows = q(`SELECT rowid AS "__rowid", * FROM ${id(t)} WHERE rowid <= ${max}${last == null ? '' : ` AND rowid > ${last}`} ORDER BY rowid LIMIT ${page}`);
      let bytes = 0;
      for (const { __rowid, ...row } of rows) { bytes += JSON.stringify(row).length; await write({ t, id: __rowid, row }); last = __rowid; }
      n += rows.length;
      if (rows.length < page) break;
      page = bytes > PAGE_BYTES ? Math.max(PAGE_MIN, Math.floor(page / 4)) : bytes < PAGE_BYTES / 4 ? Math.min(PAGE_MAX, page * 4) : page;
    }
    if (n < want) throw new Error(`${t}: ${n} rows read, ${want} expected`);
    counts[t] = n;
  }
  await write({ end: { tables: tables.length, rows: Object.values(counts).reduce((a, b) => a + b, 0) } });   // proves the file is whole
  zstd.stdin.end();
  const [[zc], [ac]] = await ended;
  if (zc !== 0 || ac !== 0) throw new Error(`zstd exit ${zc}, age exit ${ac}`);
  renameSync(tmp, out);
} catch (e) {
  zstd.kill(); age.kill(); rmSync(tmp, { force: true });
  console.error(`FAILED: ${e.message}`); process.exit(1);
}
const rows = Object.values(counts).reduce((a, b) => a + b, 0);
writeFileSync(join(outDir, 'private.summary.json'), JSON.stringify({ at: new Date().toISOString(), tables: tables.length, rows, bytes: statSync(out).size }) + '\n', { mode: 0o600 });
console.log(`OK: ${tables.length} private tables, ${rows} rows, ${statSync(out).size} bytes encrypted`);
