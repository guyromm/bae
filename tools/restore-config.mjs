#!/usr/bin/env node
// restore-config.mjs — counterpart to backup-config.mjs. Reads config-backup.json and restores the
// target/config tables + config _meta keys into the live extension DB via db.mjs (db:exec-batch).
// Uses INSERT OR IGNORE for target tables (never clobbers newer rows), and _meta upserts for config
// keys. Does NOT touch the scraper registry (apps are enabled separately) beyond a safety no-op.
//
// Usage: node tools/restore-config.mjs <backupDir-or-config-backup.json>
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const IN = process.argv[2];
if (!IN) { console.error('usage: restore-config.mjs <backupDir|config-backup.json>'); process.exit(1); }
const FILE = existsSync(IN) && statSync(IN).isDirectory() ? join(IN, 'config-backup.json') : IN;
if (!existsSync(FILE)) { console.error('not found:', FILE); process.exit(1); }
const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, 'db.mjs');
const cfg = JSON.parse(readFileSync(FILE, 'utf8'));
// The secrets file of the backup root this file sits in (see backup-config.mjs): .backups -> .config-secrets.json,
// .backups-tiktok -> .config-secrets-tiktok.json (and .instance-key-tiktok.json).
const SUF = (/^\.backups(-[a-z0-9-]+)?$/.exec(basename(dirname(dirname(resolve(FILE))))) || [])[1] || '';

// run a batch of SQL statements through db.mjs exec-batch (one CDP round-trip, one transaction).
// The worker's execBatch destructures { sql, params } per statement, so wrap bare SQL strings.
function execBatch(stmts) {
  if (!stmts.length) return;
  const statements = stmts.map((s) => typeof s === 'string' ? { sql: s, params: [] } : s);
  const payload = JSON.stringify({ type: 'db:exec-batch', statements });
  const r = spawnSync('node', [join(HERE, 'ext-msg.mjs'), '-'], { input: payload, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000, env: process.env });
  if (r.status !== 0) { console.error('exec-batch failed:', (r.stderr || r.stdout || '').slice(0, 300)); }
  return r.stdout;
}

const sqlLit = (v) => v === null || v === undefined ? 'NULL' : (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

let total = 0;
// Skip the scraper registry (apps are enabled via scraper:enable, which sets installed_sha/enabled
// correctly). Restoring it here could stamp a stale enabled/sha. All the rest are pure config data.
const SKIP = new Set(['scraper']);
// SECRETS COME FROM .config-secrets.json (#884/2): config-backup.json holds the remote tables' login fields and the
// trust secrets as NULL; the values are in the secrets file (offsite: only age-encrypted). Merged back by row id here.
// Never printed. Without the file, those rows restore with empty logins (re-enter them) and no trust groups.
let secrets = null;
{
  const sp = join(HERE, '..', `.config-secrets${SUF}.json`);
  if (existsSync(sp)) { try { secrets = JSON.parse(readFileSync(sp, 'utf8')); } catch { console.log('  .config-secrets.json unreadable: logins and trust secrets NOT restored'); } }
  else console.log('  no .config-secrets.json: remote logins and trust secrets are not restored (re-enter them)');
}
if (secrets?.meta?.p2p_trust_secrets != null) cfg.metaConfig = { ...(cfg.metaConfig || {}), p2p_trust_secrets: secrets.meta.p2p_trust_secrets };
for (const [table, rows] of Object.entries(cfg.tables || {})) {
  if (SKIP.has(table) || !rows.length) continue;
  const sec = secrets?.tables?.[table];
  if (sec) for (const row of rows) Object.assign(row, sec[String(row.id)] || {});
  const cols = Object.keys(rows[0]);
  const stmts = rows.map((row) => {
    const vals = cols.map((c) => sqlLit(row[c])).join(',');
    return `INSERT OR IGNORE INTO "${table}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${vals})`;
  });
  // chunk to keep each batch modest
  for (let i = 0; i < stmts.length; i += 200) execBatch(stmts.slice(i, i + 200));
  console.log(`  ${table}: restored ${rows.length} rows (INSERT OR IGNORE)`);
  total += rows.length;
}

// _meta config keys — upsert (config, not data; safe to set current)
const metaStmts = Object.entries(cfg.metaConfig || {}).map(([k, v]) =>
  `INSERT INTO _meta (key,value) VALUES (${sqlLit(k)},${sqlLit(v)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
if (metaStmts.length) { execBatch(metaStmts); console.log(`  _meta: set ${metaStmts.length} config keys`); }
// THE INSTANCE IDENTITY KEY (#884/2): kept outside config-backup.json (see backup-config.mjs), in .instance-key.json,
// which the offsite backup holds only age-encrypted. Restored over any key a wiped instance generated at boot, so the
// instance keeps its identity; the worker caches the key, so restart Chrome afterwards. Never printed.
{
  const ikPath = join(HERE, '..', `.instance-key${SUF}.json`);
  if (existsSync(ikPath)) {
    let ok = false;
    try { const k = JSON.parse(readFileSync(ikPath, 'utf8')); ok = k?.v === 1 && !!k.pub && !!k.priv && !!k.fp; } catch {}
    if (ok) {
      execBatch([`INSERT INTO _meta (key,value) VALUES ('instance_key',${sqlLit(readFileSync(ikPath, 'utf8'))}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`]);
      console.log('  instance_key: restored from .instance-key.json (restart Chrome so the worker loads it)');
    } else console.log('  instance_key: .instance-key.json is not a valid key, NOT restored');
  }
}

console.log(`[restore-config] done — ${total} config rows + ${metaStmts.length} meta keys from ${FILE}`);
