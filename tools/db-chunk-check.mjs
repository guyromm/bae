#!/usr/bin/env node
// db-chunk-check.mjs — STREAMING INTEGRITY CHECK of big tables on the LIVE connection, in short bites (#188/2).
//
// Why: PRAGMA quick_check is ONE SQLite opcode per table. On the two big yad2 tables it holds the single DB
// connection past any cap we accept (60 min and still not done), and capture, snapshot and P2P stop for that long.
// The maintainer (12-16): "can't you do a streaming check without them going through a disk?" This is it: no copy,
// no long hold. Each bite is one short statement; the connection is free between bites.
//
// What each bite checks, over a rowid range of the table:
//   1. TABLE PAGES: every column of every row in the range is read (length of each value, so overflow pages are read
//      too). A damaged b-tree or overflow page makes SQLite raise SQLITE_CORRUPT for that bite.
//   2. INDEX ENTRIES: for every plain index (not partial, not on expressions), each row in the range must be found
//      THROUGH that index by its key columns and rowid. A row missing from an index is counted (the corruption seen
//      on 10-19 and 11-15: an index out of step with its table).
// Not covered (quick_check covers them): index entries that point at no row, freelist and page-ownership bookkeeping.
//
// Progress is kept in .db-quick-check/chunk-state.json, so a run that stops (time budget, Chrome restart) resumes at
// the next range on the next run. Unfinished tables go first; a finished table starts over after the others finish.
//
// Usage: node tools/db-chunk-check.mjs [--tables t1,t2] [--max-minutes 120] [--rows 20000] [--pause-ms 500]
//   default tables: .db-quick-check/deferred.txt (the tables quick_check could not finish inside its cap)
// Output: one line per finding plus a summary; exit 0 = no corruption found so far, 2 = corruption found, 1 = error.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const DIR = new URL('..', import.meta.url).pathname;
const OUT = DIR + '.db-quick-check';
const STATE = OUT + '/chunk-state.json';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const MAX_MS = Number(arg('--max-minutes', '120')) * 60000;
const ROWS = Number(arg('--rows', '20000'));
const PAUSE = Number(arg('--pause-ms', '500'));
const QUERY_TIMEOUT_S = Number(arg('--query-timeout-s', '90'));
let tables = (arg('--tables', '') || '').split(',').filter(Boolean);
if (!tables.length && existsSync(OUT + '/deferred.txt')) tables = readFileSync(OUT + '/deferred.txt', 'utf8').split('\n').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_]+$/.test(s));
if (!tables.length) { console.log('nothing to check (no --tables, deferred.txt empty)'); process.exit(0); }
mkdirSync(OUT, { recursive: true });

const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
function q(sql) {
  // One statement through the extension (tools/db.mjs). A bite that does not answer inside the timeout is retried once
  // after a pause (the DB may be busy with a snapshot tick or a Chrome restart); a second miss stops the run.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // process.execPath, not 'node': cron's PATH finds /usr/bin/node v18, which has no global WebSocket for db.mjs.
      const out = execFileSync('timeout', [String(QUERY_TIMEOUT_S), process.execPath, DIR + 'tools/db.mjs', '--json', sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return JSON.parse(out);
    } catch (e) {
      const msg = String(e.stdout || '') + String(e.stderr || '') + String(e.message || '');
      if (/SQLITE_CORRUPT|malformed|disk image/i.test(msg)) { const err = new Error(msg.slice(0, 400)); err.corrupt = true; throw err; }
      if (attempt === 0) { execFileSync('sleep', ['30']); continue; }
      throw new Error(msg.slice(0, 400));
    }
  }
}

// tools/db-quick-check.sh holds the DB for a whole table at a time: wait for it (12-23: this run started inside one and
// died on the first read). Still running after an hour: leave it for the next night; the progress is kept.
const quickCheckRuns = () => { try { return execFileSync('pgrep', ['-f', '^bash tools/db-quick-check.sh'], { encoding: 'utf8' }).trim() !== ''; } catch { return false; } };
for (let i = 0; quickCheckRuns(); i++) {
  if (i === 60) { console.log(`${new Date().toISOString().slice(0, 19)}Z a quick_check is still running after an hour: not started tonight`); process.exit(0); }
  execFileSync('sleep', ['60']);
}

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1));
const t0 = Date.now();
let corruptFound = false;
const log = (s) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${s}`);

// A table whose pass is unfinished goes first, then the one finished longest ago: re-reading a finished table before
// the unfinished one would spend each night's budget on tables already checked and never finish the last one.
const rank = (t) => { const s = state[t]; return !s ? 1 : !s.done ? 0 : 2; };
const fin = (t) => Date.parse(state[t]?.finished || 0) || 0;
tables = tables.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || fin(a.t) - fin(b.t) || a.i - b.i).map((x) => x.t);
for (const t of tables) {
  if (Date.now() - t0 > MAX_MS) break;
  const cols = q(`SELECT name FROM pragma_table_info('${t}')`).map((r) => r.name);
  if (!cols.length) { log(`[${t}] no such table, skipped`); continue; }
  // The ranges below are rowid ranges: a WITHOUT ROWID table stays with quick_check (12-23: it would have ended the night's run).
  if (Number(q(`SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = '${t}'`)[0]?.wr)) { log(`[${t}] has no rowid, skipped: only quick_check can read it`); continue; }
  const idx = [];
  for (const ix of q(`SELECT name, partial FROM pragma_index_list('${t}')`)) {
    if (Number(ix.partial)) continue;
    const ic = q(`SELECT name FROM pragma_index_info('${ix.name}') ORDER BY seqno`).map((r) => r.name);
    if (!ic.length || ic.some((c) => c == null)) continue;   // expression index: not checked
    idx.push({ name: ix.name, cols: ic });
  }
  const maxId = Number(q(`SELECT MAX(rowid) AS m FROM ${ident(t)}`)[0]?.m || 0);
  let s = state[t];
  if (!s || s.done) s = state[t] = { started: new Date().toISOString(), lo: 0, rows: 0, missing: {}, corrupt: [], done: false };
  log(`[${t}] ${cols.length} columns, ${idx.length} indexes checked, rowid ${s.lo}..${maxId}`);
  const readExpr = cols.map((c) => `total(length(CAST(${ident(c)} AS BLOB)))`).join(' + ');
  while (s.lo < maxId && Date.now() - t0 < MAX_MS) {
    const lo = s.lo, hi = Math.min(maxId, lo + ROWS);
    const range = `rowid > ${lo} AND rowid <= ${hi}`;
    try {
      const r = q(`SELECT COUNT(*) AS n, ${readExpr} AS bytes FROM ${ident(t)} WHERE ${range}`)[0];
      s.rows += Number(r?.n || 0);
      for (const ix of idx) {
        const match = ix.cols.map((c) => `y.${ident(c)} IS x.${ident(c)}`).join(' AND ');
        const miss = Number(q(`SELECT COUNT(*) AS m FROM ${ident(t)} AS x WHERE x.${range}
            AND NOT EXISTS (SELECT 1 FROM ${ident(t)} AS y INDEXED BY ${ident(ix.name)} WHERE ${match} AND y.rowid = x.rowid)`)[0]?.m || 0);
        if (miss) { s.missing[ix.name] = (s.missing[ix.name] || 0) + miss; log(`[${t}] FINDING: ${miss} row(s) in rowid ${lo}..${hi} missing from index ${ix.name}`); corruptFound = true; }
      }
    } catch (e) {
      if (!e.corrupt) { log(`[${t}] stopped at rowid ${lo}: ${e.message}`); save(); process.exit(1); }
      s.corrupt.push({ lo, hi, error: e.message.slice(0, 200) }); corruptFound = true;
      log(`[${t}] FINDING: SQLITE_CORRUPT reading rowid ${lo}..${hi}: ${e.message.slice(0, 160)}`);
    }
    s.lo = hi; save();
    if (PAUSE) execFileSync('sleep', [String(PAUSE / 1000)]);
  }
  if (s.lo >= maxId) { s.done = true; s.finished = new Date().toISOString(); save(); }
  const pct = maxId ? Math.round((s.lo / maxId) * 100) : 100;
  log(`[${t}] ${s.done ? 'DONE' : 'paused'} at ${pct}%: ${s.rows} rows read, missing index entries ${JSON.stringify(s.missing)}, corrupt ranges ${s.corrupt.length}`);
}
log(`summary: ${corruptFound ? 'CORRUPTION FOUND' : 'no corruption found so far'}; state in ${STATE}`);
process.exit(corruptFound ? 2 : 0);
