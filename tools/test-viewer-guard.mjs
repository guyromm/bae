#!/usr/bin/env node
// VIEWER (#1202/5): what a view-only person's SQL may do, checked by SQLite's own authorizer with the shipped policy.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { appGuardCheck, loadAppGuard, viewerPrincipal } from '../src/db/app-guard.js';

const { oo1, capi } = await sqlite3InitModule({ print() {}, printErr() {} });
const db = new oo1.DB(':memory:');
db.exec(`CREATE TABLE scraper(id TEXT, table_prefix TEXT); INSERT INTO scraper VALUES('engine',''),('facebook','fb_'),('fbank','fb_bank_'),('yad2','yad2_');
 CREATE TABLE app_private(app TEXT, prefix TEXT); INSERT INTO app_private VALUES('fbank','fb_bank_'); CREATE TABLE app_access(app TEXT, target TEXT, status TEXT);
 CREATE TABLE _meta(key TEXT, value TEXT); INSERT INTO _meta VALUES('p2p_trust_secrets','SECRET'); CREATE TABLE app_secret(k TEXT, v TEXT);
 CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO r(v) VALUES('RAW'); CREATE TABLE yad2_ads(id TEXT); CREATE TABLE fb_bank_rows(id TEXT); CREATE TABLE sync_remote(login TEXT);
 CREATE TABLE fb_posts(id TEXT, seen_at TEXT, t TEXT); INSERT INTO fb_posts VALUES('1','2026-12-23 10','hello'),('2','2026-12-23 11','bye'); CREATE INDEX fb_posts_i ON fb_posts(id, seen_at);
 CREATE VIEW fb_raw AS SELECT v FROM r; CREATE VIEW fb_ok AS SELECT id FROM fb_posts;`);
await loadAppGuard({ query: async (sql) => ({ rows: db.exec({ sql, rowMode: 'object', returnValue: 'resultRows' }) }) });
let caller = null;
capi.sqlite3_set_authorizer(db.pointer, (_p, c, a, b, d, e) => (caller == null ? 0 : appGuardCheck(caller, c, a, b, d, e) ? 1 : 0), 0);
const run = (sql, bind) => { caller = viewerPrincipal('facebook'); try { return db.exec({ sql, bind, rowMode: 'array', returnValue: 'resultRows' }); } finally { caller = null; } };

const ALLOW = [
  [`SELECT t FROM fb_posts WHERE id = ?`, ['1']], [`SELECT COUNT(*) FROM fb_posts`], [`SELECT id FROM fb_ok`],
  [`WITH a AS (SELECT id FROM fb_posts) SELECT COUNT(*) FROM a`], [`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT SUM(i) FROM n`],
  [`SELECT s.id FROM json_each(?) j CROSS JOIN fb_posts s INDEXED BY fb_posts_i ON s.id = j.value ->> 0`, ['[["1"]]']],
  [`SELECT id, ROW_NUMBER() OVER (PARTITION BY id ORDER BY seen_at) FROM fb_posts ORDER BY 1`], [`SELECT substr(seen_at, 1, 13), MAX(id) FROM fb_posts GROUP BY 1`],
];
const DENY = [
  `SELECT value FROM _meta`, `SELECT COUNT(*) FROM _meta`, `SELECT 1 FROM _meta`, `SELECT v FROM r`, `SELECT COUNT(*) FROM r`, `SELECT v FROM fb_raw`, `SELECT id FROM yad2_ads`, `SELECT COUNT(*) FROM yad2_ads`,
  `SELECT id FROM fb_bank_rows`, `SELECT login FROM sync_remote`, `SELECT v FROM app_secret`, `SELECT sql FROM sqlite_master`, `SELECT COUNT(*) FROM sqlite_master`, `SELECT name FROM pragma_table_info('_meta')`, `SELECT COUNT(*) FROM pragma_table_info('_meta')`, `PRAGMA table_info(fb_posts)`,
  `SELECT id FROM fb_posts WHERE id IN (SELECT value FROM _meta)`, `SELECT id FROM fb_posts UNION SELECT value FROM _meta`, `WITH fb_ok AS (SELECT value FROM _meta) SELECT * FROM fb_ok`, `SELECT * FROM (SELECT value FROM _meta) AS fb_posts`,
  `SELECT id FROM fb_posts ORDER BY (SELECT value FROM _meta)`, `SELECT load_extension('x')`,
  `INSERT INTO fb_posts VALUES('3','','')`, `UPDATE fb_posts SET t = ''`, `DELETE FROM fb_posts`, `DROP TABLE fb_posts`, `CREATE TABLE fb_x(a)`, `CREATE TEMP TABLE fb_x(a)`, `CREATE TEMP VIEW _meta AS SELECT 1`, `CREATE INDEX fb_z ON fb_posts(t)`,
  `ALTER TABLE fb_posts ADD COLUMN z`, `ATTACH ':memory:' AS x`, `VACUUM`, `BEGIN`, `ANALYZE`, `REINDEX`, `PRAGMA user_version = 5`, `SELECT 1; DELETE FROM fb_posts`, `EXPLAIN DELETE FROM fb_posts`,
];
let bad = 0;
for (const [sql, bind] of ALLOW) { try { if (!run(sql, bind).length) throw new Error('no rows'); } catch (e) { bad++; console.error('FAIL should be allowed:', sql, '->', e.message); } }
for (const sql of DENY) { try { const r = run(sql); bad++; console.error('FAIL should be refused:', sql, '->', JSON.stringify(r)); } catch (e) { if (!/not authorized|prohibited|authoriz|no such function: load_extension/i.test(e.message)) { bad++; console.error('FAIL refused for another reason:', sql, '->', e.message); } } }
caller = viewerPrincipal('nosuchapp'); try { db.exec(`SELECT id FROM fb_posts`); bad++; console.error('FAIL an unknown app reads fb_posts'); } catch {} caller = null;
if (db.selectValue(`SELECT COUNT(*) FROM fb_posts`) !== 2) { bad++; console.error('FAIL rows changed'); }
if (bad) process.exit(1);
console.log(`ok: ${ALLOW.length} reads allowed, ${DENY.length} attempts refused`);
