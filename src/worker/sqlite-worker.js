// SQLite-WASM Web Worker. (Historical note: this was once pglite-worker.js; the file has since been
// renamed and nothing imports the old name.)
import { setLogSink } from './log-sink.js';
import { rExportRun, rImportRun } from './snapshot-transfer.js';
import { generateMasterSecret, encryptJson, decryptJson, generateReaderKeyPair, generateSigningKeyPair, encryptJsonForReaders, decryptJsonAsReader, keyFingerprint } from '../shared/log-crypto.js';
//
// Runs @sqlite.org/sqlite-wasm on the OPFS SyncAccessHandle Pool VFS via the
// wrapper in src/db/sqlite-db.js. This replaces the former PGlite (Postgres-in-
// WASM on OpfsAhpFS) worker. The whole class of pain that file fought —
// XLogBeginInsert / "xlog flush request not satisfied" / ERRORDATA_STACK_SIZE /
// stale postmaster.pid / ~970-file OPFS handle budget / tarball loadDataDir /
// close+reopen WAL recovery — DOES NOT EXIST here:
//   - SQLite is a single file in the SAH pool (no per-table files, no handle cap).
//   - The SAH pool VFS is fully SYNCHRONOUS and durable: there is no async WAL
//     flush to outrun, so bulk ingest can't desync the on-disk state.
//   - There is no Postgres WAL state machine to leave half-open, so no fatal
//     in-memory corruption requiring a close+reopen.
//
// What we KEEP from the old design:
//   - The offscreen↔worker message protocol (onmessage switch, id/__mid envelope).
//   - acquireDbLock(): SQLite is single-writer; the app-level mutex still serializes
//     BEGIN/COMMIT blocks so a heavy batched op and a stray query can't interleave
//     transactions. (It is no longer guarding against WASM reentrancy crashes.)
//   - Single-flight guards (_ingestInFlight / _ingestSessionsLive / _dumpInFlight).
//   - pgParams(): app SQL uses `?` placeholders; we convert to $1..$N which the
//     sqlite-wasm bind array fills positionally.
//   - The in-memory log ring + DB-persisted log table.

import { openSqliteDb, exportDb, importDb, DB_PATH, reduceUnusedCapacity, releaseSqlitePool, setAuthPolicy } from '../db/sqlite-db.js';
import { appGuardCheck, appMayTouch, loadAppGuard, isPrivateApp, secretSettingKeys, isSecretSetting } from '../db/app-guard.js';
setAuthPolicy(appGuardCheck);
import { SCHEMA_VERSION, runMigrations, engineMigrationStatus, engineMigrationConsent, engineMigrateDown } from '../db/migrations.js';
import { appMigrationStatusFor, appMigrationConsent, appMigrateDownFor } from '../db/scraper-git.js';
import { generateInstanceKey, validInstanceKey, signObject, generateEncKey, sealFor, openSealed, fingerprint, verifyObject } from '../shared/instance-key.js';
import { appDevelopers, appTrustDecided, setDevTrust, devTrustCheck, appSharing, trustOverview, codeDistrust, setCodeDistrust } from '../db/app-developers.js';
import { updateCandidate, listUpdateCandidates, keepCandidate, purgeCandidate, isIgnoredUpdate, pinnedSignerKeys } from '../db/update-candidates.js';
import { checkoutScraper, checkoutScraperWithGit, instantiateScraper, exportBundle, importBundle, repoSummary, objectIndex, exportBundlePlan, exportObjects, importObjectsPart, exportGraph, analyzeGenealogy, cloneScraper, mergeScraper, finalizeMerge, fetchPeerAsBranch, recordCodeEvent, missingCommits, headContains, engineBuildRef, commitTimeMs, applyHeldEngineUpdate } from '../db/scraper-git.js';
import { enabledScraperRuntimes } from './scraper-runtime.js';
import { describeMeta, findDecl, checkValue, unsetSettings, ENGINE_META_KEYS } from './meta-keys.js';
import { initConfigIo, listConfigEntities, exportConfig, analyzeImport, applyImport } from './config-io.js';
import { gatherLlmTools, runLlmTool } from './llm-tools.js';
import { initScheduler, runSnapshotNow, runCleanupNow, backfillOpChunk, backfillRAttrChunk, rollupRVolumeChunk } from './scheduler.js';
import { extractOpName } from '../shared/op-name.js';
import { zstdReady, zDecompress } from '../shared/zstd-codec.js';
zstdReady().catch((err) => console.error('[sqlite-worker] zstd codec init failed', err));   // start loading at worker boot
import { iterFrames } from '../shared/zstd-frames.js';
import { snapshotDump, cancelSnapshotDump, snapshotDumpPreview, snapshotAnalyze, snapshotIngest, snapshotCatalog, seedCreate, seedDelete, seedRetire, seedList, seedGet, seedUpdateMeta, seedSetRange, seedHistogram, snapshotDumpHistogram, decompressFrames, ingestBatchBegin, ingestBatch, ingestBatchEnd, ingestBatchAbort, refreshSnapshotTables, snapshotTablesByApp, snapshotTablesKeyMeta, isLocalOnlyTable, signedRowObject } from './snapshot-transfer.js';

let db = null;

// Parse a JSON column safely (null/garbage → []). Used by snap:history.
function safeJson(s) { try { return s ? JSON.parse(s) : []; } catch { return []; } }

// ---- DB mutex ----
// SQLite via the SAH-pool VFS is synchronous and single-writer. The mutex no
// longer guards against WASM reentrancy crashes (the PGlite problem); it serializes
// multi-statement transactions (BEGIN..COMMIT in execBatch / migrations / heavy
// ops) so two transaction blocks can't interleave on the one connection.
// CAPTURE FIRST (#1102 item 1, 12-16): the lock has two waiting lines. Capture writes (messages the offscreen marks
// `capture`) wait only for the statement batch holding the lock, never behind queued P2P/ingest/dump work: on 12-16 a
// peer's catalog flood queued DB checks ahead of capture and capture was dead 52 min. Everything else is FIFO as before.
// release() is idempotent.
let _dbLocked = false;
const _dbWaitCapture = [], _dbWaitOther = [];
let _dbCaptureGrants = 0;   // capture grants in a row while others wait (bounded, so a capture storm cannot starve all)
const DB_CAPTURE_BURST = 16;

function acquireDbLock(capture = false) {
  return new Promise((resolve) => {
    const grant = () => {
      _dbLocked = true;
      let done = false;
      resolve(() => {
        if (done) return;
        done = true;
        _dbLocked = false;
        let next = null;
        if (_dbWaitCapture.length && (_dbCaptureGrants < DB_CAPTURE_BURST || !_dbWaitOther.length)) { _dbCaptureGrants++; next = _dbWaitCapture.shift(); }
        else if (_dbWaitOther.length) { _dbCaptureGrants = 0; next = _dbWaitOther.shift(); }
        else if (_dbWaitCapture.length) { next = _dbWaitCapture.shift(); }
        if (next) next();
      });
    };
    if (!_dbLocked) grant();
    else (capture ? _dbWaitCapture : _dbWaitOther).push(grant);
  });
}

// ---- Single-flight guards for heavy ops ----
// At most ONE ingest and ONE seed-dump in flight at any moment. A second request of
// the same kind is rejected (caller retries) rather than piling a second long op on
// the worker. Different kinds (one ingest + one dump) may both be in flight.
// TWO BATCHED INGEST SESSIONS (#20, 2026-12-02): the P2P node ingests in two lanes, big and small, and never two
// files of the same table at once. A rule-2 bulk ingest of 0.4-0.9M rows held the single slot 67-96 min on 12-01 and
// every small table's hourly tail waited behind it (p95 6-12 h). Each session has its own accumulator and every batch
// takes the DB mutex on its own, so the two interleave batch by batch. The whole-file snap:ingest stays exclusive.
let _ingestInFlight = false;                 // a whole-file snap:ingest is running
const _ingestSessionsLive = new Set();       // batched ingest sessions between begin and end/abort
const INGEST_SESSIONS_MAX = 2;
let _dumpInFlight = false;
// rExportRun (rbackup:start) runs DETACHED and is retained here so it is not GC'd/abandoned after the
// message handler returns (see the rbackup:start handler). At most one export in flight — a second
// request is rejected rather than piling a second multi-GB scan on the single connection.
let _rbackupInFlight = null;   // the in-flight export promise, or null

// ---- Log ring buffer ----
const LOG_MAX = 500;
const logRing = [];
const _pendingLogs = [];
let _logFlushScheduled = false;

function log(source, msg, level = 'info') {
  const entry = { ts: Date.now(), source, msg, level };
  logRing.push(entry);
  if (logRing.length > LOG_MAX) logRing.shift();
  if (level === 'error') console.error(`[${source}]`, msg);
  else console.log(`[${source}]`, msg);
  if (db) {
    _pendingLogs.push({ source, level, msg: String(msg) });
    if (!_logFlushScheduled) {
      _logFlushScheduled = true;
      queueMicrotask(flushPendingLogs);
    }
    // MIRROR EVERY LEGACY log() LINE INTO app_log (2026-08-07). Migrating the ~hundreds of existing
    // call sites by hand would be a long tail of churn with a real risk of losing lines in the gap;
    // shimming here means every engine subsystem gains structured logging immediately, and call
    // sites can adopt logEvent() individually for a proper `event` key + fields.
    // The synthesised event is 'legacy.<source>' so these are trivially separable from real,
    // deliberately-keyed events when grouping — an untyped line must never masquerade as a typed one.
    try { logEvent({ scope: 'engine', source, level, event: 'legacy.' + source, msg: String(msg) }); } catch {}
  }
}

async function flushPendingLogs() {
  _logFlushScheduled = false;
  if (_pendingLogs.length === 0 || !db) return;
  const batch = _pendingLogs.splice(0);
  const release = await acquireDbLock();
  try {
    for (const { source, level, msg } of batch) {
      await db.query(
        `INSERT INTO log (source, level, msg) VALUES ($1, $2, $3)`,
        [source, level, msg]
      );
    }
  } catch {
    // log persist failures are non-critical
  } finally {
    release();
  }
}

// ---- UNIFIED OPERATIONAL LOG (app_log) ----
// One facility for the engine AND every app. See sql/schema/app_log.TABLE.sql for the schema
// rationale; the rules that matter at the WRITE side:
//
//  * BUFFERED, NEVER INLINE. A log write must never sit on the single SQLite connection in a hot
//    path — that connection is the one capture needs. Lines accumulate in memory and flush in ONE
//    multi-row INSERT on a timer. This is the same discipline as the ingest-lock lesson: never hold
//    the mutex for bookkeeping.
//  * BOUNDED. The buffer is capped and DROPS OLDEST, counting what it dropped. A log storm (the
//    exact situation you most want logs for) must never OOM the worker or wedge the DB.
//  * `event` IS THE KEY. Callers pass a stable dotted key; variable detail goes in `fields`.
const APPLOG_MAX_BUFFER = 2000;      // hard cap on unflushed lines
const APPLOG_FLUSH_MS = 5000;        // batch window
const _pendingAppLog = [];
let _appLogFlushTimer = null;
let _appLogDropped = 0;              // lines discarded by the cap since the last successful flush

// The run id groups every line from one worker session/boot. Derived from the boot time so it is
// stable for the life of the worker without needing crypto or a counter.
const APPLOG_RUN_ID = 'w' + Date.now().toString(36);

// Register with the leaf sink module so job modules (snapshot.js, scheduler.js, …) can log without
// importing this file — which would be a circular import, since this file imports them.
setLogSink((e) => logEvent(e));

function logEvent({ scope = 'engine', source = 'worker', level = 'info', event, msg = null, fields = null, runId = null } = {}) {
  if (!event) return;                                  // event is mandatory — it is the grouping key
  if (_pendingAppLog.length >= APPLOG_MAX_BUFFER) {
    // Drop the OLDEST: during a storm the newest lines describe the current state, and the tail is
    // what you actually need. Count the loss so it is visible rather than silent.
    _pendingAppLog.shift();
    _appLogDropped++;
  }
  _pendingAppLog.push({
    scope: String(scope), source: String(source), level: String(level), event: String(event),
    msg: msg == null ? null : String(msg),
    fields: fields == null ? null : (typeof fields === 'string' ? fields : safeJsonStringify(fields)),
    run_id: runId || APPLOG_RUN_ID,
  });
  if (!_appLogFlushTimer) _appLogFlushTimer = setTimeout(() => { flushAppLog().catch(() => {}); }, APPLOG_FLUSH_MS);
}

// JSON.stringify can throw (circular refs) and can produce something enormous. Neither may take the
// logger down or bloat the DB, so failures degrade to a marker and the result is length-capped.
// NOTE: distinct from safeJson() above, which PARSES (string -> object). This SERIALIZES.
function safeJsonStringify(o) {
  try {
    const s = JSON.stringify(o);
    if (typeof s !== 'string') return null;
    return s.length > 4000 ? s.slice(0, 4000) + '…"__truncated":true}' : s;
  } catch { return '{"__unserializable":true}'; }
}

async function flushAppLog() {
  if (_appLogFlushTimer) { clearTimeout(_appLogFlushTimer); _appLogFlushTimer = null; }
  if (!db || _pendingAppLog.length === 0) return;
  const batch = _pendingAppLog.splice(0);
  const dropped = _appLogDropped; _appLogDropped = 0;
  if (dropped) {
    batch.push({ scope: 'engine', source: 'logging', level: 'warn', event: 'logging.dropped',
                 msg: `${dropped} log line(s) dropped (buffer cap ${APPLOG_MAX_BUFFER})`,
                 fields: safeJsonStringify({ dropped }), run_id: APPLOG_RUN_ID });
  }
  const release = await acquireDbLock();
  try {
    // ONE multi-row INSERT, chunked. The bound-variable cap is 32766 (this bit us before on a wide
    // ingest), and each row binds 7 values — so chunk well under that rather than assuming.
    const PER_ROW = 7;
    const MAX_ROWS = Math.floor(32000 / PER_ROW);
    for (let i = 0; i < batch.length; i += MAX_ROWS) {
      const chunk = batch.slice(i, i + MAX_ROWS);
      const values = [];
      const params = [];
      for (const e of chunk) {
        values.push('(?,?,?,?,?,?,?)');
        params.push(e.scope, e.source, e.level, e.event, e.msg, e.fields, e.run_id);
      }
      await db.query(
        `INSERT INTO app_log (scope, source, level, event, msg, fields, run_id) VALUES ${values.join(',')}`,
        params
      );
    }
  } catch {
    // Log persistence is non-critical: never let it surface as an error into the caller's path.
  } finally {
    release();
  }
}

// RETENTION. Logs are the ONE table class where deletion is legitimate — unlike `r`, which is the
// source of truth and must never be trimmed (see the r-retention rule). Trim by age AND row count,
// per scope, with both caps in _meta so they are tunable without a rebuild.
async function trimAppLog() {
  if (!db) return;
  const release = await acquireDbLock();
  try {
    const g = async (k, d) => {
      try {
        const r = await db.query(`SELECT value FROM _meta WHERE key = $1`, [k]);
        const v = Number(r.rows?.[0]?.value);
        return Number.isFinite(v) && v > 0 ? v : d;
      } catch { return d; }
    };
    const days = await g('app_log_retain_days', 14);
    const perScope = await g('app_log_retain_rows_per_scope', 50000);
    await db.query(`DELETE FROM app_log WHERE ts < datetime('now', '-' || $1 || ' days')`, [String(days)]);
    // Keep the newest N per scope. Correlated on (scope, id) — the covering index serves it.
    await db.query(
      `DELETE FROM app_log WHERE id IN (
         SELECT id FROM app_log a
          WHERE (SELECT COUNT(*) FROM app_log b WHERE b.scope = a.scope AND b.id > a.id) >= $1)`,
      [String(perScope)]
    );
  } catch { /* trimming is best-effort */ } finally { release(); }
}

// ---- LOG SHARING: master secret lifecycle ----
// One generated 32-byte secret per DISTRIBUTION, in _meta.log_master_secret, with a version in
// _meta.log_master_secret_v. Per-scope keys are DERIVED from it (see shared/log-crypto.js) — which
// is exactly what lets a master secret baked into a zip also cover apps installed LATER.
//
// SHARING IS OFF BY DEFAULT (_meta.log_share_enabled). Operational logs leaving a user's machine
// must be a deliberate choice, not a side effect of installing the extension; and the no-hiding
// rule cuts against burying that decision. The secret is NOT generated until sharing is turned on,
// so an install that never opts in never even holds a log key.
async function getLogMasterSecret({ create = false } = {}) {
  if (!db) return null;
  try {
    const r = await db.query(`SELECT value FROM _meta WHERE key = 'log_master_secret'`);
    const existing = r.rows?.[0]?.value;
    if (existing) return existing;
    if (!create) return null;
    const secret = generateMasterSecret();
    await db.query(
      `INSERT INTO _meta (key, value) VALUES ('log_master_secret', $1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [secret]);
    await db.query(
      `INSERT INTO _meta (key, value) VALUES ('log_master_secret_v', '1')
       ON CONFLICT(key) DO NOTHING`);
    log('log-share', 'generated a new log master secret');
    return secret;
  } catch { return null; }
}

// ROTATION. Bumps the version and replaces the secret. Payloads carry their key version (`kv`), so
// logs encrypted under the OLD secret stay readable by anyone who still holds it — rotation limits
// FUTURE exposure, it cannot un-share what was already sent. The previous secret is retained under
// log_master_secret_prev so this install can still read back its own older seeds.
async function rotateLogMasterSecret() {
  if (!db) throw new Error('db offline');
  const cur = await getLogMasterSecret({ create: false });
  const vr = await db.query(`SELECT value FROM _meta WHERE key = 'log_master_secret_v'`);
  const nextV = (Number(vr.rows?.[0]?.value) || 1) + 1;
  const secret = generateMasterSecret();
  if (cur) {
    await db.query(`INSERT INTO _meta (key, value) VALUES ('log_master_secret_prev', $1)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [cur]);
  }
  await db.query(`INSERT INTO _meta (key, value) VALUES ('log_master_secret', $1)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [secret]);
  await db.query(`INSERT INTO _meta (key, value) VALUES ('log_master_secret_v', $1)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(nextV)]);
  log('log-share', `rotated log master secret to v${nextV}`);
  return { ok: true, version: nextV };
}

async function isLogShareEnabled() {
  if (!db) return false;
  try {
    const r = await db.query(`SELECT value FROM _meta WHERE key = 'log_share_enabled'`);
    return r.rows?.[0]?.value === '1';
  } catch { return false; }
}


// ---- LOG SHARING v2: reader keys, consumer signing keys, consumer register (#308/6) ----
// No shared secret: a consumer encrypts to the READERS' public keys (_meta.log_readers, JSON [{id, publicJwk}],
// baked into zips) and signs with its OWN key (_meta.log_consumer_key, generated here on first use, never
// exported). A reader (dev instance) holds _meta.log_reader_key ({id, publicJwk, privateJwk}), created only
// by an explicit log:reader-init, and keeps the register table log_share_consumer.
async function metaJson(key) {
  const r = await db.query(`SELECT value FROM _meta WHERE key = ?`, [key]);
  const v = r.rows?.[0]?.value;
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}
async function setMetaJson(key, value) {
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(value)]);
}
async function getLogReaders() {
  const a = await metaJson('log_readers');
  return Array.isArray(a) ? a.filter((r) => r?.id && r?.publicJwk) : [];
}
async function getConsumerSigningKey() {
  let k = await metaJson('log_consumer_key');
  if (k?.privateJwk && k?.publicJwk) return k;
  k = await generateSigningKeyPair();
  await setMetaJson('log_consumer_key', k);
  log('log-share', `generated this install's log signing key (fingerprint ${(await keyFingerprint(k.publicJwk)).slice(0, 16)})`);
  return k;
}

// ---- INSTANCE IDENTITY KEY (#884/2, forum stage 0): src/shared/instance-key.js ----
// One Ed25519 key per install in _meta.instance_key. The private key never leaves this worker: identity:get returns
// the public half, identity:sign signs an object. GENERATED ONLY WHEN THE ROW IS ABSENT: a row that exists but does not
// read back as a valid key is an error, never a reason to mint a new identity over it (a busy DB or a corrupt value
// must not silently change who this instance is: the same "unknown is not empty" rule as the P2P trust gate).
let _instanceKey = null;
async function getInstanceKey() {
  if (_instanceKey) return _instanceKey;
  const r = await db.query(`SELECT value FROM _meta WHERE key = 'instance_key'`);
  const row = r.rows?.[0];
  if (row) {
    let k = null;
    try { k = JSON.parse(row.value); } catch {}
    if (!(await validInstanceKey(k))) throw new Error('_meta.instance_key exists but is not a valid key (not replaced; fix or remove it by hand)');
    // PRIVATE MESSAGES (#884/3/1): the X25519 encryption key lives in the same object (k.enc), so it is backed up with
    // the identity. Added once to a key made before it existed; the UPDATE only lands on the value it was read from.
    if (!k.enc) {
      const upgraded = { ...k, enc: await generateEncKey() };
      await db.query(`UPDATE _meta SET value = ? WHERE key = 'instance_key' AND value = ?`, [JSON.stringify(upgraded), row.value]);
      const back = await metaJson('instance_key');
      if (!(await validInstanceKey(back)) || back.fp !== k.fp || !back.enc) throw new Error('instance key: adding the encryption key failed');
      log('identity', `added an encryption key to the instance key ${k.fp}`);
      _instanceKey = back;
      return back;
    }
    _instanceKey = k;
    return k;
  }
  const k = { ...(await generateInstanceKey()), enc: await generateEncKey() };
  await db.query(`INSERT INTO _meta (key, value) VALUES ('instance_key', ?) ON CONFLICT(key) DO NOTHING`, [JSON.stringify(k)]);
  const back = await metaJson('instance_key');   // re-read: if another caller won the race, use theirs
  if (!(await validInstanceKey(back))) throw new Error('instance key not stored');
  _instanceKey = back;
  log('identity', `generated this install's instance key ${back.fp}`);
  return back;
}

// ---- Slow-op log (>=5s ops that held the single SQLite mutex) ----
// The sink (set on sqlite-db) just buffers; we flush to slow_op_log on a microtask,
// acquiring the lock like flushPendingLogs. Buffering avoids recursing into db.query
// from inside wrap()'s timing path.
const _pendingSlowOps = [];
let _slowFlushScheduled = false;
// Reused for every openSqliteDb call (initial + restore reopens) so slow-op logging
// survives restores. onSlowOp is hoisted (function decl), safe to reference here.
const SLOW_OPTS = { onSlowOp: (e) => onSlowOp(e), slowThresholdMs: 5000 };
function onSlowOp(entry) {
  _pendingSlowOps.push(entry);
  // Also surface in the worker log ring so it's visible without querying.
  log('slow-op', `${entry.kind} ${entry.durationMs}ms ${entry.label || entry.sqlHead}`, 'warn');
  if (!_slowFlushScheduled) { _slowFlushScheduled = true; queueMicrotask(flushPendingSlowOps); }
}
async function flushPendingSlowOps() {
  _slowFlushScheduled = false;
  if (_pendingSlowOps.length === 0 || !db) return;
  const batch = _pendingSlowOps.splice(0);
  const release = await acquireDbLock();
  try {
    for (const e of batch) {
      await db.query(
        `INSERT INTO slow_op_log (kind, label, sql_head, duration_ms, rows) VALUES ($1,$2,$3,$4,$5)`,
        [e.kind, e.label, e.sqlHead, e.durationMs, e.rows]
      );
    }
  } catch { /* non-critical */ } finally { release(); }
}

// ---- Query execution ----

// LIVE HOLDER VISIBILITY (2026-09-29). The single SQLite connection is synchronous: while it is
// executing a statement the worker thread is BLOCKED inside the SAH-pool call and cannot answer any
// message (slow_op_log only records AFTER completion, so a live wedge is otherwise opaque about WHO
// is holding the lock). The one channel that escapes the block is console: console.log is synchronous
// and its line reaches the CDP console buffer BEFORE the thread blocks in the query, so an OUTSIDE
// reader (SW/offscreen/CDP) can see "which query started and has not finished" in real time. We log a
// START line right before every db.query and an END line right after, both tagged with a monotonic seq.
// A START with no matching END = the query holding the connection right now. This is console-only (no
// DB write), so it adds ~microseconds and cannot itself contend. `_qseq` also feeds an in-memory
// snapshot the `db:inflight` message returns when the worker is NOT blocked (between statements).
let _qseq = 0;
const _inflight = new Map();   // seq -> { sqlHead, startedAt }
function _qHead(sql) { return (typeof sql === 'string' ? sql : String(sql)).replace(/\s+/g, ' ').slice(0, 120); }
// Wrap db.query so EVERY statement (execQuery/Statement/Batch, snapshot ingest, slow-op flush, all of
// it) is bracketed by a START/END console line and tracked in _inflight. Returns db.query's result.
async function dbQuery(sql, params, opts) {
  const seq = ++_qseq;
  const head = _qHead(sql);
  const t0 = Date.now();
  _inflight.set(seq, { sqlHead: head, startedAt: t0 });
  // START line — flushes to the CDP console buffer synchronously, before the thread blocks in the call.
  console.log(`[q#${seq}] START ${head}`);
  try {
    return await db.query(sql, params, undefined, opts);
  } finally {
    const dt = Date.now() - t0;
    _inflight.delete(seq);
    // END line — only when it actually took a moment, to keep the console readable during bursts.
    if (dt >= 250) console.log(`[q#${seq}] END ${dt}ms ${head}`);
  }
}
// A db-shaped handle whose ONLY method is the instrumented query, for the scheduler/snapshot (which use
// nothing but `_db.query`). Passing this instead of the raw db routes the snapshot ingest INSERTs —
// historically the single heaviest holder — through the START/END console log and _inflight registry too.
const instrumentedDb = { query: (sql, params, _label, opts) => dbQuery(sql, params, opts) };

// Convert ?-style positional params to $1,$2,... (sqlite-wasm binds a $N array
// positionally). Only replaces ? that are NOT inside single-quoted strings.
function pgParams(sql, params) {
  if (!params || params.length === 0) return { sql, params: [] };
  let idx = 0;
  let inString = false;
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inString = !inString;
      out += ch;
    } else if (ch === '?' && !inString) {
      idx++;
      out += '$' + idx;
    } else {
      out += ch;
    }
  }
  return { sql: out, params };
}

// `caller`: the app on whose behalf the SQL runs (app-guard.js); null/undefined = the engine.
function callerOf(payload) {
  const a = payload?.__app;
  return typeof a === 'string' && a ? a : null;
}

async function execQuery(sql, params = [], caller = null) {
  const pg = pgParams(sql, params);
  const result = await dbQuery(pg.sql, pg.params, { caller });
  const columns = result.fields ? result.fields.map(f => f.name) : [];
  // rows are plain JS objects from sqlite-wasm (no WASM proxy), but JSON
  // round-trip keeps the contract identical to the old worker (and drops any
  // undefined values the structured-clone port would choke on).
  return JSON.parse(JSON.stringify({ rows: result.rows || [], columns }));
}

async function execStatement(sql, params = [], caller = null) {
  const pg = pgParams(sql, params);
  const result = await dbQuery(pg.sql, pg.params, { caller });
  return { changes: Number(result.affectedRows ?? 0) };
}

// Durably flush to OPFS. The SAH-pool VFS writes synchronously on every commit, so
// there is nothing to force — kept as a no-op for protocol compatibility (db:flush
// and the teardown-flush path still call it).
async function flushDatabase() {
  return { flushed: true, noop: true };
}

async function execBatch(statements, caller = null) {
  await dbQuery('BEGIN');
  const results = [];
  try {
    for (const { sql, params } of statements) {
      const pg = pgParams(sql, params || []);
      const result = await dbQuery(pg.sql, pg.params, { caller });
      results.push({ changes: Number(result.affectedRows ?? 0) });
    }
    await dbQuery('COMMIT');
  } catch (e) {
    try { await dbQuery('ROLLBACK'); } catch {}
    throw e;
  }
  return { results };
}

// ---- Message handler ----

self.onmessage = async (e) => {
  const { id, type, ...payload } = e.data;
  // libzstd (WASM) must be initialised before any decode/encode in this worker; resolves at once after the first time.
  try { await zstdReady(); } catch (err) { console.error('[sqlite-worker] zstd codec init failed', err); }
  const _msgStart = Date.now();
  if (type.startsWith('snap:seed')) console.log(`[sqlite-worker] received ${type} id=${id}`);

  // APP DATA GUARD (#1158/1): what an app's own code may not ask the engine to do on its behalf. SQL is checked by the
  // authorizer; these are the engine operations that read or export data outside it (whole-DB dumps, r backups, config
  // export, consumer zips, settings writes, access decisions) and snapshot operations on a private app's tables.
  const appCaller = callerOf(payload);
  if (appCaller) {
    const refused = /^(db:dump|db:close-for-reload|db:reclaim-unused|rbackup:|config:(export|apply|meta-set|meta-clear)|scraper:(access-set|package-consumer-zip|export-devenv|enable|disable|migrate-|dev-trust-set|trust-overview|code-distrust|merge|update-keep|update-purge|engine-update-|recurring$))/.test(type)
      || (type.startsWith('snap:') && [payload.table, payload.name, payload.view, ...(Array.isArray(payload.tables) ? payload.tables : [])]
        .some((t) => typeof t === 'string' && !appMayTouch(appCaller, t)));
    if (refused) { self.postMessage({ __mid: id, error: `${type}: not allowed from app code (${appCaller})` }); return; }
  }

  // Logs are always available (in-memory ring) — no DB access needed
  if (type === 'get-logs') {
    self.postMessage({ __mid: id, entries: [...logRing] });
    return;
  }

  // In-flight query registry — reads pure in-memory JS state, NEVER the DB, so it answers even while
  // the DB is under load (as long as the worker's event loop can dispatch this message; when the worker
  // is BLOCKED mid-statement, read the console START/END lines instead — see dbQuery). Returns each
  // currently-running query's SQL-head and how long it has been running, longest-held first — i.e. the
  // holder(s) of the single connection right now.
  if (type === 'db:inflight') {
    const now = Date.now();
    const rows = [..._inflight.entries()]
      .map(([seq, v]) => ({ seq, sqlHead: v.sqlHead, ms: now - v.startedAt }))
      .sort((a, b) => b.ms - a.ms);
    self.postMessage({ __mid: id, inflight: rows, seq: _qseq, tripped: db?._watch?.tripped ?? 0 });
    return;
  }

  // Manually abort the currently-running statement (kill ONE query, not Chrome). Sets the watchdog's
  // force flag; the progress handler aborts the statement with SQLITE_INTERRUPT on its next tick.
  // CAVEAT: if the worker is HARD-blocked inside a synchronous statement, this message cannot be
  // dispatched until that statement yields to the event loop — so it lands reliably between statements
  // or during a statement that still ticks its progress handler. The time-CEILING watchdog (in
  // sqlite-db.js) is the path that fires WITHOUT any message and is the real anti-wedge backstop.
  if (type === 'db:interrupt') {
    const ok = db?.forceInterrupt ? db.forceInterrupt() : false;
    self.postMessage({ __mid: id, interrupted: ok });
    return;
  }

  // cleanup:run manages its OWN per-batch locking (it acquires+releases the DB lock per
  // batch so capture inserts interleave during a long cleanup). It must therefore run
  // OUTSIDE the blanket message lock below — acquiring the lock here too would
  // self-deadlock the per-batch acquire. (snap:run, by contrast, wants a single lock
  // hold, so it stays in the switch under the blanket lock.)
  // r.op backfill — ONE bounded chunk, then return. Like cleanup:run it manages its OWN lock
  // (backfillOpChunk acquires/releases per chunk), so it must run OUTSIDE the blanket message lock
  // below — taking it here too would self-deadlock on the FIFO mutex's second acquire.
  // r ATTRIBUTION BACKFILL (r.app / r.src_id). Manages its OWN per-chunk lock, so like cleanup:run
  // and backfill-op:run it MUST run outside the blanket message lock below — taking it here too
  // would self-deadlock on the FIFO mutex's second acquire.
  //
  // NOT ON AN ALARM BY DEFAULT — see the disabled `backfill-op` alarm in background/index.js. That
  // backfill starved `scraper:runtimes` and left CAPTURE DEAD while collectors kept driving pages,
  // and this one has the same shape on a table that has since grown to 118 GB. Triggered manually
  // (DB → Retire) so it runs under observation, with capture watched, rather than unattended.
  // r VOLUME ROLLUP — manages its own per-window lock, so it runs OUTSIDE the blanket message lock
  // for the same reason as cleanup:run / backfill-*:run (taking it here too self-deadlocks).
  // r BACKUP / RETIRE. Manages its own per-window lock (streamed export), so it runs OUTSIDE the
  // blanket message lock like the other long jobs. DEFAULTS TO BACKUP: no delete path is wired up
  // yet, and none will be until the export has been proven on real data.
  // DIAGNOSTIC: run the export SYNCHRONOUSLY and return whatever it throws. Four guesses in a row
  // failed to explain why jobs stall on 'pending' with no marker and no error; the detached call
  // swallows the reason. This awaits it so the caller sees the real exception.
  if (type === 'rbackup:debug') {
    try {
      const r = await rExportRun(db, Number(payload?.jobId), log, { ...(payload || {}) }, acquireDbLock);
      self.postMessage({ __mid: id, ok: true, r });
    } catch (err) {
      self.postMessage({ __mid: id, error: String(err?.stack || err?.message || err).slice(0, 600) });
    }
    return;
  }

  if (type === 'rbackup:start') {
    try {
      const mode = payload?.mode === 'retire' ? 'retire' : 'backup';
      const rel = await acquireDbLock();
      let jobId;
      try {
        // RESOLVE THE SELECTION TO ID BOUNDS. The operator picks a DATE RANGE (plus apps/origins);
        // ids are what the export and any delete actually use, and they are pinned HERE so rows
        // arriving mid-run can never be swept up by a ts window that has since moved.
        const tsFrom = payload?.tsFrom || null;   // 'YYYY-MM-DD' inclusive
        const tsTo   = payload?.tsTo   || null;   // 'YYYY-MM-DD' inclusive (expanded to end-of-day)
        // INCREMENTAL BY ID (2026-09-21) — the scheduled daily backup selects by raw id, not date:
        // it exports `id > idFrom` (EXCLUSIVE) up to the current MAX. id is the PK, so this is a clean
        // covering seek and pins the range so mid-run captures aren't swept in. When idFrom is given we
        // use it INSTEAD of a ts window (the two are alternative selectors on the same append-only table).
        const idFromReq = (payload?.idFrom != null && Number.isFinite(Number(payload.idFrom))) ? Number(payload.idFrom) : null;
        const wh = [], pr = [];
        if (idFromReq != null) { pr.push(idFromReq); wh.push(`id > $${pr.length}`); }
        if (tsFrom) { pr.push(tsFrom); wh.push(`ts >= $${pr.length}`); }
        if (tsTo)   { pr.push(tsTo + ' 23:59:59'); wh.push(`ts <= $${pr.length}`); }
        const apps = Array.isArray(payload?.apps) && payload.apps.length ? payload.apps : null;
        const orgs = Array.isArray(payload?.origins) && payload.origins.length ? payload.origins : null;
        // BARE COLUMNS, NEVER COALESCE — same rule as the export's own filter. Wrapping the column
        // defeats r_app_id_idx and turns this bounds query into a scan of the WHOLE id range, which
        // hung the job BEFORE rExportRun was even called (row stuck on 'pending', no error, no
        // phase_detail). I fixed the export's filter and left this copy behind; both must match.
        const q1 = (v) => `'${String(v).replace(/'/g, "''")}'`;
        if (apps) {
          const real = apps.filter(a => a !== '(unattributed)');
          const parts = [];
          if (real.length) parts.push(`app IN (${real.map(q1).join(',')})`);
          if (real.length !== apps.length) parts.push(`app IS NULL`);
          wh.push(`(${parts.join(' OR ')})`);
        }
        if (orgs) {
          const real = orgs.filter(o => o !== 'local');
          const parts = [];
          if (real.length) parts.push(`origin IN (${real.map(q1).join(',')})`);
          if (orgs.includes('local')) parts.push(`(origin = 'local' OR origin IS NULL)`);
          wh.push(`(${parts.join(' OR ')})`);
        }
        const whereSql = wh.length ? 'WHERE ' + wh.join(' AND ') : '';

        const b = await db.query(
          `SELECT COALESCE(MIN(id),0) lo, COALESCE(MAX(id),0) hi, COUNT(*) n,
                  COALESCE(SUM(nbytes),0) bytes FROM r ${whereSql}`, pr);
        let lo = Number(b.rows?.[0]?.lo) || 0, hi = Number(b.rows?.[0]?.hi) || 0;
        let n = Number(b.rows?.[0]?.n) || 0, bytes = Number(b.rows?.[0]?.bytes) || 0;
        if (!n) throw new Error('selection matches no rows');
        // PER-RUN ROW CAP (2026-09-21) — the STREAMED backup buffers chunks in the offscreen doc before
        // downloading, so an unbounded first run (300k rows of full response bodies) OOMs the doc
        // ("Array buffer allocation failed" at ~52k). maxRows bounds each run to a small file; the
        // scheduled backup advances its watermark by the exported range and the NEXT run continues, so
        // a big first backup completes over several passes and steady-state is one small file/day. We
        // re-resolve hi to the id of the maxRows-th matching row so id_to is exact.
        const maxRows = Number(payload?.maxRows) > 0 ? Number(payload.maxRows) : 0;
        if (maxRows && n > maxRows) {
          const cap = await db.query(`SELECT id FROM r ${whereSql} ORDER BY id LIMIT 1 OFFSET $${pr.length + 1}`, [...pr, maxRows - 1]);
          const capId = Number(cap.rows?.[0]?.id);
          if (Number.isFinite(capId)) {
            hi = capId;
            const rb = await db.query(`SELECT COUNT(*) n, COALESCE(SUM(nbytes),0) bytes FROM r ${whereSql}${wh.length ? ' AND' : ' WHERE'} id <= $${pr.length + 1}`, [...pr, hi]);
            n = Number(rb.rows?.[0]?.n) || 0; bytes = Number(rb.rows?.[0]?.bytes) || 0;
          }
        }
        const ins = await db.query(
          `INSERT INTO r_retirement (mode, ts_from, ts_to, id_from, id_to, apps, origins,
                                     est_rows, est_bytes, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending') RETURNING id`,
          [mode, tsFrom, tsTo, String(Math.max(0, lo - 1)), String(hi),
           apps ? JSON.stringify(apps) : null,
           orgs ? JSON.stringify(orgs) : null,
           String(n), String(bytes)]);
        jobId = ins.rows?.[0]?.id;
      } finally { rel(); }

      // ACK IMMEDIATELY, THEN RUN DETACHED (2026-09-05). The two earlier designs BOTH wedged:
      //   (a) reply-first + fire-and-forget: the promise was not retained across the handler return
      //       and the export was abandoned before its first statement (row stuck 'pending', NULL
      //       phase_detail).
      //   (b) await-then-reply (the version this replaces): the handler NEVER posts `__mid` until the
      //       whole export finishes, so the offscreen's `workerBusy` stays TRUE for the export's ENTIRE
      //       duration. The offscreen dispatches ONE worker message at a time (hi/loQueue drain only
      //       when !workerBusy), so a multi-minute export HEAD-OF-LINE BLOCKS every db:query and every
      //       capture db:exec behind it — capture dies, health probes time out, and if the first `q()`
      //       hasn't emitted a heartbeat within 45s the watchdog force-resets the worker mid-run. That
      //       is the observed "watchdog: worker response lost" wedge (verified live 2026-09-05).
      // THE FIX: post `__mid` NOW (jobId + started) so `workerBusy` clears and the worker returns to
      // draining capture/queries. Then run the export DETACHED, RETAINED at module scope
      // (_rbackupInFlight) so it is not abandoned. rExportRun calls db.query DIRECTLY (its own q()/lock
      // per statement), so each statement is a short worker turn that interleaves with capture through
      // the normal one-at-a-time dispatch — no head-of-line block. Progress/heartbeats flow through the
      // ledger and snap:progress, not this response.
      const opts = { ...(payload || {}) };
      if (payload?.stream) {
        let seq = 0;
        opts.onChunk = async (bytes) => {
          // COPY, NEVER TRANSFER (see below): a structured clone of a ~32 MB chunk is cheap next to
          // producing it, and transferring a VIEW over a pooled zstd buffer detaches memory it owns.
          const copy = new Uint8Array(bytes.length);
          copy.set(bytes);
          self.postMessage({ type: 'rbackup:chunk', jobId, seq: seq++, bytes: copy });
        };
      }
      // SINGLE-FLIGHT: never run two exports at once on the one connection.
      if (_rbackupInFlight) {
        self.postMessage({ __mid: id, error: 'an r-backup export is already in progress' });
        // roll the just-created ledger row back to error so it is not a phantom 'pending'
        try { const rel2 = await acquireDbLock(); try { await db.query(`UPDATE r_retirement SET status='error', error='another export already in flight', finished_at=datetime('now') WHERE id=$1`, [String(jobId)]); } finally { rel2(); } } catch {}
        return;
      }
      // Ack the caller NOW with the jobId — this is what frees the offscreen dispatcher.
      self.postMessage({ __mid: id, ok: true, started: true, jobId });
      // Run DETACHED and RETAINED. The .finally clears the in-flight slot so the next backup can run.
      _rbackupInFlight = rExportRun(db, jobId, log, opts, acquireDbLock).then((res) => {
        if (payload?.stream) { try { self.postMessage({ type: 'rbackup:chunk', jobId, done: true, rows: res?.rows, bytes: res?.bytes }); } catch {} }
      }).catch(async (e) => {
        const msg = String(e?.stack || e?.message || e).slice(0, 400);
        log('r-export', `job #${jobId} failed: ${msg}`, 'error');
        if (payload?.stream) { try { self.postMessage({ type: 'rbackup:chunk', jobId, done: true, error: msg }); } catch {} }
        try {
          const rel = await acquireDbLock();
          try {
            // `?` in TEXT order — the worker binds by placeholder POSITION (was error=$2 ... id=$1 with [id, msg]: no-op).
            await db.query(`UPDATE r_retirement SET status='error', error=?,
                                   finished_at=datetime('now') WHERE id=?`, [msg, String(jobId)]);
          } finally { rel(); }
        } catch {}
      }).finally(() => { _rbackupInFlight = null; });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  // RESTORE from a backup file. `asOrigin` set => treat the rows as a PEER's (fresh local ids,
  // identity preserved in (origin, src_id)); omitted => our own backup, original ids kept so the 34
  // views joining on req_id still resolve.
  if (type === 'rbackup:import') {
    try {
      if (!payload?.file) throw new Error('no file');
      self.postMessage({ __mid: id, ok: true, started: true });
      rImportRun(db, payload.file, log, payload, acquireDbLock).catch((e) =>
        log('r-import', `import failed: ${e?.message}`, 'error'));
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  // Stop an in-flight snap:dump (backup disk guard). Handled before the DB mutex: the dump holds it between batches.
  if (type === 'snap:dump-cancel') {
    cancelSnapshotDump();
    self.postMessage({ __mid: id, ok: true, inFlight: _dumpInFlight });
    return;
  }

  // List available backup files so the UI can offer a restore without guessing names.
  if (type === 'rbackup:list') {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('snap-transfer', { create: true });
      const out = [];
      for await (const [name, h] of dir) {
        if (h.kind === 'file' && name.startsWith('r-backup-')) {
          const f = await h.getFile();
          out.push({ name, size: f.size, at: f.lastModified });
        }
      }
      self.postMessage({ __mid: id, ok: true, files: out.sort((a, b) => b.at - a.at) });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  if (type === 'rvolume:run') {
    try { self.postMessage({ __mid: id, ...(await rollupRVolumeChunk(payload || {})) }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  if (type === 'backfill-rattr:run') {
    try {
      const r = await backfillRAttrChunk(payload?.hostMap || [], payload || {});
      self.postMessage({ __mid: id, ...r });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  if (type === 'backfill-op:run') {
    try { const r = await backfillOpChunk(extractOpName, payload || {}); self.postMessage({ __mid: id, ...r }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  // snap:run runs OUTSIDE the blanket message lock and manages the DB mutex ITSELF via yieldLock,
  // releasing it between every table and every materialization. Under the blanket lock a single pass
  // held the connection for its entire duration (13.2s snapshot INSERTs + a 5.4s window-function
  // materialization over 207k reaction rows), which starved scraper:runtimes and KILLED CAPTURE.
  // Same pattern as cleanup:run / snapshotDump / snapshotIngest.
  if (type === 'snap:run') {
    try {
      const onProgress = (p) => self.postMessage({ type: 'snap:run-progress', ...p });
      let release = await acquireDbLock();
      const yieldLock = async () => {
        if (release) { release(); release = null; }
        await new Promise(r => setTimeout(r, 0));   // let the queued message run
        release = await acquireDbLock();            // re-acquire at the BACK of the queue
      };
      try {
        const res = await runSnapshotNow({ trigger: payload?.trigger || 'scheduled', onProgress, yieldLock });
        self.postMessage({ __mid: id, ...(res && res.skipped ? { ok: false, skipped: res.skipped } : { ok: true, ...res }) });
      } finally { if (release) release(); }
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  if (type === 'cleanup:run') {
    // app_log retention rides the EXISTING cleanup alarm rather than adding another one — logs are
    // exactly the kind of housekeeping this job is for, and a second alarm would be one more thing
    // competing for the single connection. trimAppLog takes/releases the lock itself, so it runs
    // here OUTSIDE the blanket message lock alongside runCleanupNow.
    try { await runCleanupNow(); await trimAppLog(); self.postMessage({ __mid: id, ok: true }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  // LOGGING RUNS OUTSIDE THE BLANKET MESSAGE LOCK — IT MUST NOT SIT UNDER IT.
  // flushAppLog() acquires the DB mutex itself, and that mutex is FIFO and NOT reentrant: handling
  // these inside the switch (i.e. while this message already holds `release`) makes the flush wait
  // forever for a lock its own message is holding. Symptom when it was wrong: log:write NEVER
  // responded (CDP probe timed out) while db:query on the same connection answered instantly.
  // Same reason cleanup:run / snap:run / backfill-op:run are handled up here.
  //
  // log:write also has no business taking the DB lock at all — logEvent() only BUFFERS in memory,
  // so it answers immediately and the caller never waits on the DB to record a line.
  if (type === 'log:write') {
    const lines = Array.isArray(payload?.lines) ? payload.lines : (payload?.event ? [payload] : []);
    for (const l of lines) {
      try {
        logEvent({
          scope: l.scope || 'engine', source: l.source || 'app', level: l.level || 'info',
          event: l.event, msg: l.msg, fields: l.fields, runId: l.runId,
        });
      } catch {}
    }
    self.postMessage({ __mid: id, ok: true, accepted: lines.length });
    return;
  }
  if (type === 'log:flush') {
    try { await flushAppLog(); self.postMessage({ __mid: id, ok: true }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }

  // ---- LOG SHARING CONTROL + ENCRYPTED EXPORT/IMPORT ----
  // These handle their own locking (or need none) and are answered before the blanket lock for the
  // same reason as the two above.
  if (type === 'log:share-state') {
    try {
      const enabled = await isLogShareEnabled();
      const secret = await getLogMasterSecret({ create: false });
      const vr = db ? await db.query(`SELECT value FROM _meta WHERE key='log_master_secret_v'`) : null;
      // NEVER return the secret itself to a caller that only asked for STATE. The zip builder asks
      // for it explicitly via log:export-secret; a status poll must not spray a credential around.
      self.postMessage({ __mid: id, ok: true, enabled, hasSecret: !!secret,
                         version: Number(vr?.rows?.[0]?.value) || (secret ? 1 : 0) });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  if (type === 'log:share-set') {
    try {
      const on = payload?.enabled ? '1' : '0';
      await db.query(`INSERT INTO _meta (key, value) VALUES ('log_share_enabled', $1)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [on]);
      // Only mint a secret when sharing is actually turned ON — an install that never opts in
      // should never hold a log key at all.
      const secret = on === '1' ? await getLogMasterSecret({ create: true }) : null;
      logEvent({ scope: 'engine', source: 'log-share', level: 'warn',
                 event: on === '1' ? 'logshare.enabled' : 'logshare.disabled',
                 msg: `log sharing ${on === '1' ? 'ENABLED' : 'disabled'}` });
      self.postMessage({ __mid: id, ok: true, enabled: on === '1', hasSecret: !!secret });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // ---- v2 key management (#308/6) ----
  // Make THIS install a log reader. Explicit only: a consumer never becomes a reader by itself. Idempotent; returns
  // the reader's public key (shareable) and adds this reader to log_readers so its own exports address it.
  if (type === 'log:reader-init') {
    try {
      // payload.readerId, NOT payload.id: the message relay owns `id` (request/response correlation), so a reader name sent
      // as `id` replaced it and the reply never matched its request (the call just hung, 11-20 22:2xZ).
      const readerId = String(payload?.readerId || '').trim();
      let rk = await metaJson('log_reader_key');
      if (!rk?.privateJwk) {
        if (!readerId) throw new Error('reader id required (e.g. agent@host)');
        const kp = await generateReaderKeyPair();
        rk = { id: readerId, publicJwk: kp.publicJwk, privateJwk: kp.privateJwk };
        await setMetaJson('log_reader_key', rk);
        log('log-share', `this install is now log reader ${readerId}`);
      }
      const readers = await getLogReaders();
      if (!readers.some((r) => r.id === rk.id)) { readers.push({ id: rk.id, publicJwk: rk.publicJwk }); await setMetaJson('log_readers', readers); }
      self.postMessage({ __mid: id, ok: true, reader: { id: rk.id, publicJwk: rk.publicJwk, fingerprint: await keyFingerprint(rk.publicJwk) } });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // Set the reader list (public keys only), e.g. on a dev instance adding the other dev instance.
  if (type === 'log:readers-set') {
    try {
      const list = (Array.isArray(payload?.readers) ? payload.readers : []).filter((r) => r?.id && r?.publicJwk?.x && r?.publicJwk?.y)
        .map((r) => ({ id: String(r.id), publicJwk: { crv: r.publicJwk.crv, kty: r.publicJwk.kty, x: r.publicJwk.x, y: r.publicJwk.y } }));
      await setMetaJson('log_readers', list);
      log('log-share', `log readers set: ${list.map((r) => r.id).join(', ') || '(none)'}`);
      self.postMessage({ __mid: id, ok: true, readers: list.length });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // For the ZIP BUILDER: the readers' PUBLIC keys. Not a secret, which is the point of v2.
  if (type === 'log:export-readers') {
    try { self.postMessage({ __mid: id, ok: true, readers: await getLogReaders() }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  if (type === 'log:consumers') {
    try {
      const r = await db.query(`SELECT fingerprint, label, peer_id, task, first_seen, last_used, bundles, revoked_at, revoke_note FROM log_share_consumer ORDER BY first_seen`);
      self.postMessage({ __mid: id, ok: true, consumers: r.rows || [] });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  if (type === 'log:consumer-revoke') {
    try {
      const fp = String(payload?.fingerprint || '');
      const r = await db.query(`UPDATE log_share_consumer SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP), revoke_note = ? WHERE fingerprint = ?`, [String(payload?.note || ''), fp]);
      log('log-share', `revoked log consumer ${fp.slice(0, 16)}`);
      self.postMessage({ __mid: id, ok: true, changed: r.changes ?? null });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  if (type === 'log:rotate-secret') {
    try { self.postMessage({ __mid: id, ...(await rotateLogMasterSecret()) }); }
    catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // Used by the ZIP BUILDER to bake the secret into a distribution. Deliberately a SEPARATE message
  // from log:share-state so handing out the credential is always an explicit act.
  if (type === 'log:export-secret') {
    try {
      const secret = await getLogMasterSecret({ create: true });
      const vr = await db.query(`SELECT value FROM _meta WHERE key='log_master_secret_v'`);
      self.postMessage({ __mid: id, ok: true, secret, version: Number(vr.rows?.[0]?.value) || 1 });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // Adopt a secret handed over by a distribution zip (consumer install bootstrap).
  if (type === 'log:import-secret') {
    try {
      if (!payload?.secret) throw new Error('no secret supplied');
      await db.query(`INSERT INTO _meta (key, value) VALUES ('log_master_secret', $1)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(payload.secret)]);
      await db.query(`INSERT INTO _meta (key, value) VALUES ('log_master_secret_v', $1)
                      ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(payload.version || 1)]);
      log('log-share', 'adopted a log master secret from a distribution');
      self.postMessage({ __mid: id, ok: true });
    } catch (err) { self.postMessage({ __mid: id, error: err.message }); }
    return;
  }
  // ENCRYPTED EXPORT of a scope's log lines — the payload a peer receives.
  // Bounded by sinceId + limit so this can never turn into an unbounded scan of a growing table.
  if (type === 'log:export') {
    let release2 = null;
    try {
      if (!(await isLogShareEnabled())) throw new Error('log sharing is disabled');
      // v2 (#308/6) when this install has readers' public keys; v1 (shared master secret) only for an install
      // that predates v2 and still holds just the secret. A v2 install never needs the secret.
      const readers = await getLogReaders();
      const secret = readers.length ? null : await getLogMasterSecret({ create: false });
      if (!readers.length && !secret) throw new Error('no log readers and no legacy log secret');
      // scope '*' (the default) means EVERY scope — engine AND every installed app, including apps
      // installed AFTER the zip was built. That is what makes this future-proof: the requester never
      // has to know which apps the consumer runs, and a newly-installed app's logs are covered the
      // moment it writes its first line. A specific scope can still be requested for a targeted pull.
      const scope = String(payload?.scope || '*');
      const sinceId = Number(payload?.sinceId) || 0;
      const limit = Math.min(Number(payload?.limit) || 5000, 20000);
      release2 = await acquireDbLock();
      // ONLY OUR OWN LINES. Re-exporting lines we received from a peer would launder another
      // install's data through ours and make provenance unrecoverable downstream.
      const allScopes = scope === '*';
      const r = await db.query(
        `SELECT id, ts, scope, source, level, event, msg, fields, run_id, seen_at
           FROM app_log
          WHERE id > ? AND origin = 'local'${allScopes ? '' : ' AND scope = ?'}
          ORDER BY id LIMIT ?`,
        // `?` in TEXT order (2026-10-19): with $1/$3/$2 the positional binder put `limit` into scope and `scope`
        // into LIMIT, so every SCOPED pull returned nothing / errored.
        allScopes ? [String(sinceId), String(limit)] : [String(sinceId), scope, String(limit)]);
      release2(); release2 = null;
      const rows = r.rows || [];
      // The ENVELOPE is keyed on the requested scope label ('*' for an all-scopes pull). Each ROW
      // still carries its own `scope`, so app attribution survives inside the bundle — the envelope
      // key just has to match on both sides, and both derive it from this same label.
      let env;
      if (readers.length) {
        env = await encryptJsonForReaders(readers, scope, { scope, rows }, await getConsumerSigningKey());
      } else {
        const vr = await db.query(`SELECT value FROM _meta WHERE key='log_master_secret_v'`);
        env = await encryptJson(secret, scope, { scope, rows }, Number(vr.rows?.[0]?.value) || 1);
      }
      self.postMessage({ __mid: id, ok: true, envelope: env, count: rows.length,
                         maxId: rows.length ? rows[rows.length - 1].id : sinceId });
    } catch (err) {
      if (release2) { try { release2(); } catch {} }
      self.postMessage({ __mid: id, error: err.message });
    }
    return;
  }
  // IMPORT a peer's encrypted log bundle. Decryption failure = REJECT, never partial-accept.
  if (type === 'log:import') {
    let release3 = null;
    try {
      const env = payload?.envelope;
      if (!env) throw new Error('no envelope');
      const peer = String(payload?.peer || 'peer');
      let data;
      let consumerFp = null;
      if (env.v === 2) {
        // v2 (#308/6): verify the consumer's signature, decrypt with THIS reader's private key, and accept only a
        // consumer that is not revoked in log_share_consumer. An unknown key is registered on first verified use
        // (trust on first use, logged loudly) so each consumer is attributable and revocable alone.
        const rk = await metaJson('log_reader_key');
        if (!rk?.privateJwk) throw new Error('this install is not a log reader (no log_reader_key)');
        const dec = await decryptJsonAsReader(rk.id, rk.privateJwk, env);
        consumerFp = dec.signerFp;
        const reg = await db.query(`SELECT revoked_at FROM log_share_consumer WHERE fingerprint = ?`, [consumerFp]);
        if (reg.rows?.[0]?.revoked_at) throw new Error(`log consumer ${consumerFp.slice(0, 16)} is revoked (${reg.rows[0].revoked_at})`);
        if (!reg.rows?.length) {
          await db.query(`INSERT INTO log_share_consumer (fingerprint, public_jwk, label, peer_id, task) VALUES (?, ?, ?, ?, '#308/6')`,
            [consumerFp, JSON.stringify(dec.signer), peer, String(payload?.peerId || '')]);
          logEvent({ scope: 'engine', source: 'log-share', level: 'warn', event: 'logshare.consumer_registered',
                     msg: `new log consumer registered: ${peer} (key ${consumerFp.slice(0, 16)})`, fields: { fingerprint: consumerFp, peer } });
        }
        data = dec.value;
      } else {
      const secret = await getLogMasterSecret({ create: false });
      if (!secret) throw new Error('no log master secret — cannot decrypt peer logs');
      // TRY THE CURRENT SECRET, THEN THE PREVIOUS ONE.
      // Access from a distributed consumer must not expire. A consumer zip carries the secret that
      // was current when it was BUILT; if the producer later rotates, every already-distributed
      // consumer still encrypts under the OLD key. Without this fallback, rotating would silently
      // orphan every install ever shipped — the opposite of indefinite access. Rotation still limits
      // exposure going forward (new zips carry the new key); it just cannot strand existing ones.
      // GCM authenticates, so a failure on BOTH keys means DO NOT TRUST — never accept unverified.
      try {
        data = await decryptJson(secret, env);
      } catch (firstErr) {
        let prev = null;
        try {
          const pr = await db.query(`SELECT value FROM _meta WHERE key='log_master_secret_prev'`);
          prev = pr.rows?.[0]?.value || null;
        } catch {}
        if (!prev) throw firstErr;
        data = await decryptJson(prev, env);   // throws again if this key is wrong too — correct
        log('log-share', `decrypted a bundle from ${peer} with the PREVIOUS log key (pre-rotation consumer)`);
      }
      }
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      if (!rows.length) { self.postMessage({ __mid: id, ok: true, inserted: 0 }); return; }
      release3 = await acquireDbLock();
      // origin = the PEER, never 'local'. Conflating a peer's lines with our own would make
      // "is this happening on other installs?" — the entire point of sharing — unanswerable.
      // The peer's own `id` is NOT reused as our primary key (it is only unique per install);
      // we let ours autoincrement and keep theirs inside fields for traceability.
      const PER_ROW = 9;
      const MAX_ROWS = Math.floor(32000 / PER_ROW);
      let inserted = 0;
      for (let i = 0; i < rows.length; i += MAX_ROWS) {
        const chunk = rows.slice(i, i + MAX_ROWS);
        const vals = [], params = [];
        for (const e of chunk) {
          // STAMP THE PEER'S OWN ROW ID into fields.__peer_id. Our `id` autoincrements locally and
          // says nothing about their sequence, so without this the next pull has no watermark and
          // re-downloads the peer's entire log every time. Merged into their existing fields rather
          // than replacing them, so structured detail survives.
          let fields = e.fields ?? null;
          try {
            const o = fields ? JSON.parse(fields) : {};
            o.__peer_id = e.id;
            fields = JSON.stringify(o);
          } catch { fields = JSON.stringify({ __peer_id: e.id, __raw: String(fields).slice(0, 500) }); }
          vals.push('(?,?,?,?,?,?,?,?,?)');
          params.push(e.ts || null, e.scope || 'engine', e.source || 'peer', e.level || 'info',
                      e.event || 'peer.unknown', e.msg ?? null,
                      fields, e.run_id ?? null, peer);
        }
        await db.query(
          `INSERT INTO app_log (ts, scope, source, level, event, msg, fields, run_id, origin)
           VALUES ${vals.join(',')}`, params);
        inserted += chunk.length;
      }
      release3(); release3 = null;
      if (consumerFp) await db.query(`UPDATE log_share_consumer SET last_used = CURRENT_TIMESTAMP, bundles = bundles + 1 WHERE fingerprint = ?`, [consumerFp]);
      log('log-share', `imported ${inserted} log line(s) from ${peer}${consumerFp ? ` (v2, consumer ${consumerFp.slice(0, 16)})` : ' (v1)'}`);
      self.postMessage({ __mid: id, ok: true, inserted });
    } catch (err) {
      if (release3) { try { release3(); } catch {} }
      self.postMessage({ __mid: id, error: err.message });
    }
    return;
  }

  let release = await acquireDbLock(payload.capture === true);
  // yieldLock is called by heavy ops (snap:ingest/dump) BETWEEN autocommit batches. It must
  // RELEASE the DB mutex and re-acquire it at the back of the queue, so a queued db:query
  // (e.g. the dashboard's SELECT 1, a health check, a capture insert) can run in the gap.
  // Without this release, a big ingest (131k rows → ~260 chunks) holds the lock for MINUTES
  // and every db:query behind it times out at the offscreen 30s/45s watchdog — the exact wedge
  // that stranded a fresh consumer's first sync (SELECT 1 unresponsive 30s+; posts/comments
  // downloads stalled behind the reactions ingest). Releasing between chunks is SAFE because
  // heavy ops commit per-chunk (autocommit — no transaction spans a yield); the only invariant
  // is that no BEGIN..COMMIT block straddles a yieldLock (none do). This mirrors how cleanup:run
  // manages per-batch locking so capture interleaves during a long cleanup.
  // pauseMs: how long to stay OFF the lock before re-queueing (a pause taken while still holding
  // the lock — as the dump used to do — paces nothing).
  const yieldLock = async (pauseMs = 0) => {
    release();                                   // let a queued op take the lock
    await new Promise(r => setTimeout(r, pauseMs));  // yield the event loop so it actually runs
    release = await acquireDbLock();             // re-queue behind whoever grabbed it
  };
  try {
    let result;

    if (type === 'get-status') {
      result = await getStatus();
      self.postMessage({ __mid: id, ...result });
      return;
    }

    if (type === 'db:restore') {
      result = await restoreDatabase(payload);
      self.postMessage({ __mid: id, ...result });
      return;
    }

    if (!db) {
      self.postMessage({ __mid: id, error: 'database is offline (restore/dump in progress)' });
      return;
    }

    switch (type) {
      case 'db:reclaim-unused':
        // SAFE partial disk reclaim — drops unused SAH-pool slots only. Never touches
        // live DB data. Reclaims the empty backing files the pool accumulated.
        result = await reduceUnusedCapacity(16);
        log('reclaim', `pool capacity ${result.capacityBefore} → ${result.capacityAfter} (removed ${result.removed} unused slots; ${result.fileCount} in use)`);
        break;

      // APP DATA GUARD (#1158/1): __app is set by the service worker / dashboard host, never trusted from app code
      // (they overwrite it): the app whose dashboard or collector sent this SQL. Absent = an engine page or the engine.
      case 'db:query':
        result = await execQuery(payload.sql, payload.params, callerOf(payload));
        break;


      // Gather the OpenAI tool list from all enabled apps' manifest `tools[]` (read-only SQL tools).
      // The SW hands `openaiTools` to the LLM; the worker keeps the SQL — it's never sent to the model.
      case 'llm:gather-tools': {
        const g = await gatherLlmTools(db, execQuery);
        result = { ok: true, tools: g.openaiTools };   // registry stays worker-side
        break;
      }
      // Execute one gathered tool by fq name with the model's args. Re-gathers to look up the SQL
      // (so the SW never carries executable SQL), binds params, runs read-only. → { ok, columns, rows }.
      case 'llm:run-tool': {
        const g = await gatherLlmTools(db, execQuery);
        result = await runLlmTool(execQuery, g.registry, payload.name, payload.args || {});
        break;
      }

      case 'db:exec':
        result = await execStatement(payload.sql, payload.params, callerOf(payload));
        break;

      case 'db:exec-batch':
        result = await execBatch(payload.statements, callerOf(payload));
        break;

      case 'db:dump':
        result = await dumpDatabase();
        break;

      case 'db:flush':
        result = await flushDatabase();
        break;

      // CLOSE BEFORE RELOAD (2026-10-09). The SW's build-stamp auto-reload used to call
      // chrome.runtime.reload() while this worker still held the OPFS SyncAccessHandles; the new worker's
      // open then failed and the DB stayed "offline (restore/dump in progress)" until a Chrome restart.
      // It fired on every merge that brought a peer's dist/ (new build-stamp.txt) — 2026-10-08 21:04 and
      // 2026-10-09 02:15, each a capture outage. Runs under the DB mutex, so an in-flight statement
      // finishes first; afterwards every op fails fast as offline until the reload replaces this worker.
      case 'db:close-for-reload': {
        let released = false;
        try { await db?.close(); } catch (e) { log('reload', `close failed: ${e?.message}`); }
        db = null;
        try { released = releaseSqlitePool(); } catch (e) { log('reload', `pool release failed: ${e?.message}`); }
        log('reload', `DB closed for extension reload (pool released: ${released})`);
        result = { closed: true, released };
        break;
      }

      // ---- APP + ENGINE SCHEMA MIGRATIONS (docs/APP-SCHEMA-MIGRATIONS.md) ----
      // slug 'engine' = the engine's OWN schema (sql/migrations, applied at boot by runMigrations) — NOT
      // the 'engine' code repo in the DB git store, so it must never reach checkoutScraper.
      // status: ledger + pending (incl. destructive/heavy ones awaiting consent).
      case 'scraper:migrations':
        result = payload.slug === 'engine' ? await engineMigrationStatus(db) : await appMigrationStatusFor(db, payload.slug);
        break;
      // consent to a DESTRUCTIVE or HEAVY migration (never auto-applied), then apply it now.
      case 'scraper:migrate-consent': {
        // MIGRATION ID AS migrationId (2026-12-09, #355/15): this handler unpacks the message as { id, type, ...payload },
        // so a consent's own `id` field was swallowed as the message id and every consent failed 'slug and id required'
        // (websites 0002 had to be consented by writing its _meta key). The migration id now travels as migrationId.
        const mid = payload.migrationId ?? payload.migration_id;
        if (!payload.slug || mid == null) throw new Error('slug and migrationId required');
        result = payload.slug === 'engine' ? await engineMigrationConsent(db, mid, log) : await appMigrationConsent(db, payload.slug, mid, log);
        break;
      }
      // roll the schema back to version `to` via the stored down scripts; destructive ones need force.
      // Pass `oid` = the app rev to stand up afterwards (else the current package re-applies the ups).
      // For the engine, the running build re-applies its ups at next boot — downgrade the engine code too.
      case 'scraper:migrate-down':
        if (!payload.slug || payload.to == null) throw new Error('slug and to required');
        result = payload.slug === 'engine'
          ? await engineMigrateDown(db, payload.to, { force: !!payload.force }, log)
          : await appMigrateDownFor(db, payload.slug, payload.to, { force: !!payload.force, oid: payload.oid || null }, log);
        break;

      case 'scraper:checkout': {
        // Check out a scraper's package from the DB-stored git repo at installed_sha.
        // Returns the file list + whether a manifest is present (validation/inspection).
        log('scraper', `checkout ${payload.slug}: start`);
        const co = await checkoutScraper(db, payload.slug, payload.oid || null);
        log('scraper', `checkout ${payload.slug}: ${co.files.size} files @ ${String(co.sha).slice(0,8)}`);
        result = { sha: co.sha, files: [...co.files.keys()], hasManifest: !!co.manifest, manifest: co.manifest || null };
        break;
      }

      case 'scraper:repo-summary': {
        // Cheap repo descriptor for P2P catalog advertisement (slug, head, objectCount).
        result = await repoSummary(db, payload.slug);
        break;
      }

      // ---- CONFIG export / import (engine + app configuration portability) ----
      case 'config:list':
      case 'config:export':
      case 'config:analyze':
      case 'config:apply': {
        initConfigIo(execQuery);   // config-io queries via execQuery ($N→? translation + clean rows)
        // All app slugs (everything registered except the engine repo).
        const slugsRes = await execQuery(`SELECT id FROM scraper WHERE id <> $1`, ['engine']);
        const appSlugs = (slugsRes.rows || []).map(r => r.id);
        if (type === 'config:list') {
          result = await listConfigEntities(db, appSlugs);
        } else if (type === 'config:export') {
          result = await exportConfig(db, appSlugs, payload.selection || null);
        } else if (type === 'config:analyze') {
          result = await analyzeImport(db, appSlugs, payload.imported || {});
        } else {
          result = await applyImport(db, appSlugs, payload.decisions || []);
        }
        break;
      }

      case 'config:meta-list':
      case 'config:meta-set':
      case 'config:meta-clear': {
        // _meta SETTINGS EDITOR (#431 step 6; see meta-keys.js). The worker decides what the page may see: secret values
        // never leave it, long values go as a preview. Writes only to DECLARED, non-state keys (clear only to clearable
        // ones), type-checked, and each one goes in app_log with who made it (the page passes who: 'ui'; an agent
        // using tools/ext-msg.mjs should pass who: 'agent:<name>'). Fields are flat on the message:
        // { type: 'config:meta-set', key, value, who }.
        const rts = await enabledScraperRuntimes(db);
        const apps = rts.map((rt) => ({ slug: rt.slug, prefix: rt.manifest?.tablePrefix || '', collection: rt.manifest?.raw?.collection || rt.manifest?.collection || null,
                                         decls: Array.isArray(rt.manifest?.raw?.config?.keys) ? rt.manifest.raw.config.keys : [] }));
        const ownerOf = (key) => apps.find((a) => a.prefix && key.startsWith(a.prefix)) || null;
        if (type === 'config:meta-list') {
          const scope = String(payload?.scope || 'engine');
          const app = scope === 'engine' ? null : apps.find((a) => a.slug === scope);
          if (scope !== 'engine' && !app) throw new Error(`unknown app scope '${scope}'`);
          const r = await db.query(`SELECT key, substr(value, 1, 20000) AS value, length(value) AS len FROM _meta ORDER BY key`);
          // An app's secret settings live in app_secret (app-guard.js); listed here like the rest, value hidden.
          if (app) {
            const isSk = (k) => isSecretSetting({ config: { keys: app.decls } }, k);
            r.rows = r.rows.filter((x) => !isSk(x.key));
            const sr = await db.query(`SELECT key, value, length(value) AS len FROM app_secret WHERE app = $1`, [app.slug]);
            r.rows.push(...sr.rows.filter((x) => isSk(x.key)));
            r.rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
          }
          const rows = [];
          for (const x of r.rows) {
            const owner = ownerOf(x.key);
            if (app ? owner?.slug !== app.slug : !!owner) continue;
            const d = describeMeta(x.key, x.value, owner?.decls || []);
            d.length = Number(x.len) || 0;
            rows.push(d);
          }
          // Declared settings with no value yet are listed too, as "not set" (with the default the code uses): the user can
          // only enter a setting the page shows. For an app also the switches its manifest names (autocollect, worker tabs).
          const named = app ? [app.collection?.autocollectKey, app.collection?.workerCountKey] : [];
          rows.push(...unsetSettings(rows.map((x) => x.key), app ? app.decls : ENGINE_META_KEYS, named, app?.decls || []));
          rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
          // Settings the user adds one by one (a declared pattern with addable: true, e.g. one login per account).
          const addable = app ? app.decls.filter((d) => d.pattern && d.addable && d.kind !== 'state')
            .map((d) => ({ pattern: d.pattern, type: d.type || 'string', secret: !!d.secret, description: d.description || '', label: d.label || '' })) : [];
          result = { scope, rows, addable };
          break;
        }
        const key = String(payload?.key || '');
        const owner = ownerOf(key);
        const decl = findDecl(key, owner?.decls || []);
        const who = String(payload?.who || 'unknown').slice(0, 60);
        // A secret setting of an app is stored in app_secret, not _meta (app-guard.js).
        const inSecrets = !!owner && isSecretSetting({ config: { keys: owner.decls } }, key);
        const old = inSecrets
          ? (await db.query(`SELECT value FROM app_secret WHERE app = $1 AND key = $2`, [owner.slug, key])).rows[0]?.value ?? null
          : (await db.query(`SELECT value FROM _meta WHERE key = $1`, [key])).rows[0]?.value ?? null;
        const shown = (v) => (decl?.secret || describeMeta(key, v, owner?.decls || []).hidden) ? '‹hidden›' : (v == null ? '(unset)' : String(v).slice(0, 200));
        if (type === 'config:meta-clear') {
          if (!decl?.clearable) throw new Error(`${key} is not a clearable flag`);
          if (inSecrets) await db.query(`DELETE FROM app_secret WHERE app = $1 AND key = $2`, [owner.slug, key]);
          else await db.query(`DELETE FROM _meta WHERE key = $1`, [key]);
          logEvent({ source: 'config', event: 'config.meta_clear', msg: `${key} cleared by ${who} (was ${shown(old)})`, fields: { key, who } });
          result = { ok: true, key, cleared: true };
          break;
        }
        if (!decl) throw new Error(`${key} is not declared: undeclared keys are read-only`);
        if (decl.pattern && !/^[A-Za-z0-9_:.-]{1,80}$/.test(key)) throw new Error(`${key}: letters, digits and _ : . - only`);
        if (decl.kind === 'state') throw new Error(`${key} is runtime state: editing it by hand skips or repeats work`);
        const chk = checkValue(decl, payload?.value);
        if (!chk.ok) throw new Error(`${key}: ${chk.error}`);
        if (inSecrets) {
          await db.query(`INSERT INTO app_secret (app, key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                          ON CONFLICT (app, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, [owner.slug, key, chk.value]);
        } else {
          await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, chk.value]);
        }
        // A setting the user just changed (a login added) must not wait out the app's worker sleep (a once-a-day round
        // asleep until tomorrow): end the sleep, and the service worker's next ensure pass (<= 2 min) opens its tab.
        const wh = rts.find((rt) => rt.slug === owner?.slug)?.manifest?.collection?.workerHash;
        if (wh) await db.query(`DELETE FROM _meta WHERE key = $1`, ['worker_sleep_until:' + wh]);
        logEvent({ source: 'config', event: 'config.meta_set', msg: `${key} set by ${who}: ${shown(old)} -> ${shown(chk.value)}`, fields: { key, who } });
        result = { ok: true, key };
        break;
      }

      // APP DATA GUARD (#1158/1). An app's collector asks for one of its own secret settings (its site login). Only the
      // owning app gets it: __app is set by the service worker from the collector's page, never by the app.
      case 'scraper:secret-get': {
        const key = String(payload?.key || '');
        if (!appCaller) throw new Error('scraper:secret-get: for app collectors only');
        const raw = (await enabledScraperRuntimes(db)).find((rt) => rt.slug === appCaller)?.manifest?.raw;
        if (!raw || !isSecretSetting(raw, key)) throw new Error(`${key}: not a secret setting of ${appCaller}`);
        result = { value: (await db.query(`SELECT value FROM app_secret WHERE app = $1 AND key = $2`, [appCaller, key])).rows[0]?.value ?? null };
        break;
      }
      // The names (never the values) of the asking app's stored secret settings, e.g. every "mizrahi_login:*" the user
      // added, so its collector can go through them.
      case 'scraper:secret-list': {
        if (!appCaller) throw new Error('scraper:secret-list: for app collectors only');
        const raw = (await enabledScraperRuntimes(db)).find((rt) => rt.slug === appCaller)?.manifest?.raw;
        const keys = (await db.query(`SELECT key FROM app_secret WHERE app = $1 AND value IS NOT NULL AND value <> '' ORDER BY key`, [appCaller])).rows.map((x) => x.key);
        result = { keys: raw ? keys.filter((k) => isSecretSetting(raw, k)) : [] };
        break;
      }

      // Access requests between apps, for the Apps page: list them, and approve / deny / revoke one (engine pages only).
      case 'scraper:access-list': {
        const rows = (await db.query(`SELECT a.app, a.target, a.status, a.requested_at, a.decided_at,
                                             (SELECT 1 FROM app_private p WHERE p.app = a.app) AS app_private,
                                             (SELECT 1 FROM app_private p WHERE p.app = a.target) AS target_private
                                        FROM app_access a ORDER BY a.status = 'pending' DESC, a.app, a.target`)).rows || [];
        const priv = (await db.query(`SELECT app FROM app_private ORDER BY app`)).rows.map((x) => x.app);
        // An app asking sees only its own requests (it checks them before reading, so it never trips the guard).
        result = appCaller ? { rows: rows.filter((r) => r.app === appCaller) } : { rows, private: priv };
        break;
      }
      case 'scraper:access-set': {
        const app = String(payload?.app || ''), target = String(payload?.target || ''), status = String(payload?.status || '');
        if (!['approved', 'denied', 'pending'].includes(status)) throw new Error(`bad status '${status}'`);
        if (status === 'approved' && !isPrivateApp(app)) throw new Error(`${app} is not a private app: only a private app can be given another app's data (its own tables never leave this browser)`);
        // Params are bound in the order each $N first appears in the text (not by its number): keep them in order.
        const r = await db.query(`UPDATE app_access SET status = $1, decided_at = ${status === 'pending' ? 'NULL' : 'CURRENT_TIMESTAMP'}
                                   WHERE app = $2 AND target = $3`, [status, app, target]);
        if (!r.affectedRows) throw new Error(`no access request from ${app} for ${target}`);
        await loadAppGuard(db);
        logEvent({ source: 'config', event: 'app.access_set', msg: `${app} reading ${target}: ${status} (by ${String(payload?.who || 'ui').slice(0, 60)})`, fields: { app, target, status } });
        result = { ok: true, app, target, status };
        break;
      }

      case 'scraper:targets': {
        // ENGINE TARGETS (#431 step 4; contract agreed with dev-a in board thread 6218). Each enabled app lists its
        // targets and queues in manifest.targets = [{ label, sql, total_sql?, limit? }]. The app's SQL ORDERs its own
        // rows (due / priority first): the engine appends the LIMIT, so an unordered query would show an arbitrary
        // slice. Columns (all optional but target): target, url, enabled, due (0/1), next_at (in the past = overdue),
        // last_visit, yield (new items on the last visit, the app's number), backoff_until, priority, note. total_sql
        // returns one number for 'N of M'. Each query is timed; the engine renders and never recomputes (constraint 6).
        const apps = [];
        for (const rt of await enabledScraperRuntimes(db)) {
          const lists = Array.isArray(rt.manifest?.raw?.targets) ? rt.manifest.raw.targets : [];
          if (!lists.length) continue;
          const out = { slug: rt.slug, lists: [] };
          for (const t of lists) {
            const limit = Math.min(1000, Math.max(1, Number(t?.limit) || 200));
            const one = { label: String(t?.label || 'targets'), rows: [], total: null, limit, ms: null, error: null };
            const t0 = Date.now();
            try {
              const sql = String(t?.sql || '').trim().replace(/;\s*$/, '');
              if (!sql) throw new Error('no sql');
              // The app's own SQL runs as the app (app-guard.js).
              one.rows = (await db.query(`${sql} LIMIT ${limit}`, [], undefined, { caller: rt.slug })).rows || [];
              if (t?.total_sql) { const r0 = (await db.query(String(t.total_sql), [], undefined, { caller: rt.slug })).rows[0]; one.total = r0 ? Number(Object.values(r0)[0]) : null; }
            } catch (e) { one.error = String(e.message || e).slice(0, 200); }
            one.ms = Date.now() - t0;
            out.lists.push(one);
          }
          apps.push(out);
        }
        result = { now: new Date().toISOString(), apps };
        break;
      }

      case 'scraper:recurring': {
        // RECURRING ACTIONS (#1164/2): everything that runs again and again, per app and for the engine, in one list.
        // Read from the state each job already keeps (cheap reads only, never a scan of a big table):
        // - collection: the app's autocollect switch, its worker tabs' sleep until the next round (worker:sleep),
        //   its wall, the newest row of its snapshot tables (one index seek each, as scraper:overview);
        // - the app's own list (manifest.recurring = [{ label, sql }], run as the app like manifest.targets): one row
        //   per action with any of action, every, last_run, next_at, status, new_items, note;
        // - derived tables: materialized (everyMinutes, _meta mat_lastrun), rollups (every, _meta rollup_wm),
        //   aggregates (each snapshot run); compute jobs (compute_job_state);
        // - remotes: export (sync_remote), import lists (import_remote), priority lists, pull queues;
        // - engine: the last snapshot runs. The page adds the service worker's alarms (chrome.alarms).
        // payload.app limits it to one app (the app's Recurring tab).
        const only = payload?.app ? String(payload.app) : null;
        const meta = async (k) => (k ? (await db.query(`SELECT value FROM _meta WHERE key = $1`, [k])).rows[0]?.value ?? null : null);
        const json = (v) => { try { return JSON.parse(v); } catch { return null; } };
        const msIso = (v) => (Number(v) > 0 ? new Date(Number(v)).toISOString() : null);
        const plus = (iso, min) => { const t = Date.parse(String(iso || '').replace(' ', 'T') + (/[zZ]$|[+-]\d\d:?\d\d$/.test(String(iso || '')) ? '' : 'Z')); return Number.isFinite(t) && min > 0 ? new Date(t + min * 60000).toISOString() : null; };
        const tableExists = async (t) => (await db.query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = $1`, [t])).rows.length > 0;
        const rows = [];
        const add = (r) => rows.push({ app: r.app, kind: r.kind, action: r.action, every: r.every ?? null, last_run: r.last_run ?? null,
          next_at: r.next_at ?? null, status: r.status ?? null, new_items: r.new_items ?? null, note: r.note ?? null });
        await refreshSnapshotTables(db);
        const keyMeta = new Map(snapshotTablesKeyMeta().map((m) => [m.name, m]));
        const byApp = snapshotTablesByApp();
        const prefixes = [];
        for (const rt of await enabledScraperRuntimes(db)) {
          const slug = rt.slug, raw = rt.manifest?.raw || {}, pfx = rt.manifest?.tablePrefix || '';
          if (pfx) prefixes.push({ slug, pfx });
          if (only && only !== slug) continue;
          // Collection
          const col = raw.collection || {};
          // Effort apps (a collector, not self-driving, e.g. yad2) have no collection block: the service worker opens
          // their tabs on the shared '_w' slot, so they are listed too.
          const effort = !!raw.collector && !col.selfDrive && !!(raw.collector.matches || raw.match?.hosts || []).length;
          if (col.autocollectKey || col.workerHash || effort) {
            const ac = col.autocollectKey ? await meta(col.autocollectKey) : null;
            const sleep = col.workerHash ? Number(await meta('worker_sleep_until:' + col.workerHash)) || 0 : 0;
            // Two kinds of wall: one a collector records itself (<prefix>wall, needs a person), and the service
            // worker's bot-wall back-off per worker slot (bot_wall_cooldown:<marker> = epoch ms, streak alongside).
            let wall = json(await meta(`${pfx}wall`));
            const marker = col.workerHash || '_w';
            const coolUntil = Number(await meta('bot_wall_cooldown:' + marker)) || 0;
            if (coolUntil > Date.now()) wall = { retry_at: msIso(coolUntil), streak: json(await meta('bot_wall_streak:' + marker))?.n ?? wall?.streak };
            let last = null;
            for (const t of (byApp.find((a) => a.prefix === pfx)?.tables || [])) {
              const obs = keyMeta.get(t)?.observedAt || 'seen_at';
              const led = (await db.query(`SELECT 1 AS x FROM pragma_index_list($1) il, pragma_index_info(il.name) ii
                                           WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = $2 LIMIT 1`, [t, obs])).rows.length > 0;
              if (!led) continue;
              const m = (await db.query(`SELECT MAX("${obs}") AS m FROM "${t}"`)).rows[0]?.m;
              if (m && (!last || String(m) > String(last))) last = String(m);
            }
            const off = col.autocollectKey && !(ac === '1' || ac === 'true');
            const walled = !!wall && (!wall.retry_at || Date.parse(wall.retry_at) > Date.now());   // no retry time = held until a person clears it
            add({ app: slug, kind: 'collection', action: col.selfDrive ? 'collection (worker tabs)' : effort && !col.workerHash ? 'collection (worker tabs, shared slot)' : 'collection',
              last_run: last, next_at: off ? null : walled ? wall.retry_at : sleep > Date.now() ? msIso(sleep) : null,
              status: off ? 'off' : walled ? 'walled' : sleep > Date.now() ? 'asleep' : 'on',
              note: [off ? `${col.autocollectKey} is off` : null, walled ? `bot wall, streak ${wall.streak ?? '?'}` : null,
                     sleep > Date.now() ? 'round done, tabs closed until the next one' : null, last ? 'last run = newest captured row' : null].filter(Boolean).join('; ') || null });
          }
          // The app's own recurring actions
          for (const d of (Array.isArray(raw.recurring) ? raw.recurring : [])) {
            try {
              const sql = String(d?.sql || '').trim().replace(/;\s*$/, '');
              if (!sql) throw new Error('no sql');
              for (const r of ((await db.query(`${sql} LIMIT 100`, [], undefined, { caller: slug })).rows || []))
                add({ app: slug, kind: 'app', action: r.action ?? d.label ?? 'action', every: r.every, last_run: r.last_run, next_at: r.next_at,
                      status: r.status, new_items: r.new_items, note: r.note });
            } catch (e) { add({ app: slug, kind: 'app', action: String(d?.label || 'recurring'), status: 'error', note: String(e.message || e).slice(0, 200) }); }
          }
          // Derived tables
          for (const m of (Array.isArray(raw.materialized) ? raw.materialized : [])) {
            if (!m?.target) continue;
            const ev = Number(m.everyMinutes) || 0, isSql = !!m.sql && !m.source;
            const last = isSql ? msIso(await meta('mat_lastrun:' + pfx + m.target)) : null;
            add({ app: slug, kind: 'derived', action: `table ${pfx}${m.target}`, every: ev ? `${ev} min` : 'each snapshot run',
                  last_run: last, next_at: last && ev ? plus(last, ev) : null, note: isSql ? 'recomputed' : 'incremental' });
          }
          for (const j of (Array.isArray(raw.rollup) ? raw.rollup : [])) {
            if (!j?.table) continue;
            const ev = Number(j.every) > 0 ? Number(j.every) : 30, last = await meta('rollup_wm:' + pfx + j.table);
            add({ app: slug, kind: 'derived', action: `metrics ${pfx}${j.table}`, every: `${ev} min`, last_run: last, next_at: plus(last, ev),
                  note: `${Object.keys(j.metrics || {}).length} metrics` });
          }
          const aggs = Array.isArray(raw.aggregates) ? raw.aggregates : [];
          if (aggs.length) add({ app: slug, kind: 'derived', action: `${aggs.length} running aggregate${aggs.length > 1 ? 's' : ''}`, every: 'each snapshot run',
                                 note: aggs.map((a) => a?.name).filter(Boolean).join(', ').slice(0, 300) });
          // Compute jobs
          if (await tableExists('compute_job_state')) {
            for (const c of (await db.query(`SELECT job, running, processed_total, last_batch, last_run_at, last_ok_at, last_error FROM compute_job_state WHERE slug = $1 ORDER BY job`, [slug])).rows)
              add({ app: slug, kind: 'compute', action: `compute ${c.job}`, every: 'every ~3 min', last_run: c.last_run_at,
                    status: c.running ? 'running' : c.last_error && (!c.last_ok_at || String(c.last_ok_at) < String(c.last_run_at)) ? 'error' : 'ok',
                    new_items: c.last_batch, note: c.last_error ? String(c.last_error).slice(0, 200) : `${c.processed_total ?? 0} done in all` });
          }
          // Priority list
          const pl = await meta('priority_list_url:' + slug);
          if (pl) {
            const st = json(await meta('priority_list_status:' + slug)) || {};
            add({ app: slug, kind: 'import', action: 'priority list', every: '30 min', last_run: st.at ?? null, status: st.ok === false ? 'error' : st.at ? 'ok' : null,
                  new_items: st.rows ?? null, note: st.error ? String(st.error).slice(0, 200) : null });
          }
        }
        const appOfTable = (t) => { let best = null; for (const p of prefixes) if (String(t || '').startsWith(p.pfx) && (!best || p.pfx.length > best.pfx.length)) best = p; return best?.slug || 'engine'; };
        // Remotes (never the credential columns)
        if (await tableExists('sync_remote')) {
          for (const s of (await db.query(`SELECT r.id, r.name, r.snapshot_table, r.enabled, s.last_pushed_at, s.last_error, s.pushed_count
                                            FROM sync_remote r LEFT JOIN sync_remote_state s ON s.remote_id = r.id ORDER BY r.id`)).rows) {
            const app = appOfTable(s.snapshot_table);
            if (only && only !== app) continue;
            add({ app, kind: 'export', action: `export ${s.name || s.id}`, every: '10 min', last_run: s.last_pushed_at,
                  status: !s.enabled ? 'off' : s.last_error ? 'error' : 'ok', new_items: null,
                  note: [s.snapshot_table, s.last_error ? String(s.last_error).slice(0, 160) : null, s.pushed_count != null ? `${s.pushed_count} sent in all` : null].filter(Boolean).join('; ') });
          }
        }
        if (await tableExists('import_remote')) {
          for (const s of (await db.query(`SELECT id, name, target_table, every_minutes, enabled FROM import_remote ORDER BY id`)).rows) {
            const app = appOfTable(s.target_table);
            if (only && only !== app) continue;
            const st = json(await meta('import_remote_status:' + s.id)) || {};
            add({ app, kind: 'import', action: `import ${s.name || s.id}`, every: `${s.every_minutes || 30} min`, last_run: st.at ?? null,
                  next_at: s.enabled ? plus(st.at, Number(s.every_minutes) || 30) : null, status: !s.enabled ? 'off' : st.ok === false ? 'error' : st.at ? 'ok' : null,
                  new_items: st.rows ?? null, note: [s.target_table, st.error ? String(st.error).slice(0, 160) : null].filter(Boolean).join('; ') });
          }
        }
        if (!only && await tableExists('queue_remote')) {
          for (const s of (await db.query(`SELECT id, name, every_minutes, enabled FROM queue_remote ORDER BY id`)).rows) {
            const st = json(await meta('queue_remote_status:' + s.id)) || {};
            add({ app: 'engine', kind: 'import', action: `pull queue ${s.name || s.id}`, every: `${s.every_minutes || 5} min`, last_run: st.at ?? null,
                  next_at: s.enabled ? plus(st.at, Number(s.every_minutes) || 5) : null, status: !s.enabled ? 'off' : st.ok === false ? 'error' : st.at ? 'ok' : null,
                  new_items: st.items ?? st.rows ?? null, note: st.error ? String(st.error).slice(0, 160) : null });
          }
        }
        // Engine: the snapshot run (it also drives every app's derived tables)
        if (!only) {
          const sr = (await db.query(`SELECT started_at, finished_at, status, total_inserted, error FROM snapshot_run_history ORDER BY id DESC LIMIT 1`)).rows[0];
          if (sr) add({ app: 'engine', kind: 'engine', action: 'snapshot (captured traffic -> app tables, then derived tables)', every: '30 min',
                        last_run: sr.started_at, next_at: plus(sr.started_at, 30), status: sr.error ? 'error' : (sr.status || 'ok'), new_items: sr.total_inserted,
                        note: sr.error ? String(sr.error).slice(0, 200) : null });
        }
        result = { now: new Date().toISOString(), rows };
        break;
      }

      case 'scraper:overview': {
        // ENGINE OVERVIEW (#431 step 5, contract agreed with dev-a in board thread 6097): one row per enabled app, from
        // cheap reads only (constraint 1: never a COUNT/GROUP over a big table on open).
        // - lastCapture: MAX(observedAt) of each app snapshot table whose index LEADS with observedAt (one seek each).
        //   Liveness, not yield: rule-2 tables keep a row per sighting, so it moves on every re-visit.
        // - yield: manifest.overview.yield entries. {rollup, kind:'counter'}: a cumulative metric the app writes to
        //   <prefix>queue_stats_ts, read by (metric, at) seeks; today = latest - last before 00:00 UTC, yesterday the
        //   same a day back, a negative difference (dedupe, rebuild) is null ('?'). {sql}: one row {today, yesterday}
        //   from a small table, timed. Gauges (pages_due…) are never diffed.
        // - wall (_meta <prefix>wall), autocollect / worker count (collection.autocollectKey / workerCountKey) and
        //   the worker-tab marker; the page counts the open tabs itself (chrome.tabs).
        const meta = async (k) => (k ? (await db.query(`SELECT value FROM _meta WHERE key = $1`, [k])).rows[0]?.value ?? null : null);
        const hasTable = async (t) => (await db.query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = $1`, [t])).rows.length > 0;
        await refreshSnapshotTables(db);   // the app -> tables map, from the current manifests (as snap:tables does)
        const keyMeta = new Map(snapshotTablesKeyMeta().map((m) => [m.name, m]));
        const byApp = snapshotTablesByApp();
        const apps = [];
        for (const rt of await enabledScraperRuntimes(db)) {
          const raw = rt.manifest?.raw || {};
          const prefix = rt.manifest?.tablePrefix || '';
          const row = { slug: rt.slug, prefix, lastCapture: null, yield: [], wall: null, autocollect: null, workerCount: null,
                        workerHash: raw.collection?.workerHash || null };
          for (const t of (byApp.find((a) => a.prefix === prefix)?.tables || [])) {
            const obs = keyMeta.get(t)?.observedAt || 'seen_at';
            const led = (await db.query(`SELECT 1 AS x FROM pragma_index_list($1) il, pragma_index_info(il.name) ii
                                         WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = $2 LIMIT 1`, [t, obs])).rows.length > 0;
            if (!led) continue;
            const m = (await db.query(`SELECT MAX("${obs}") AS m FROM "${t}"`)).rows[0]?.m;
            if (m && (!row.lastCapture || String(m) > String(row.lastCapture))) row.lastCapture = String(m);
          }
          const statsTable = `${prefix}queue_stats_ts`;
          const haveStats = prefix && await hasTable(statsTable);
          for (const y of (Array.isArray(raw.overview?.yield) ? raw.overview.yield : [])) {
            const out = { label: String(y?.label || y?.rollup || 'yield'), today: null, yesterday: null, ms: null, error: null };
            const t0 = Date.now();
            try {
              if (y?.rollup && y.kind === 'counter' && haveStats) {
                const at = async (before) => (await db.query(
                  `SELECT value FROM "${statsTable}" WHERE metric = $1${before ? ` AND at < ${before}` : ''} ORDER BY at DESC LIMIT 1`,
                  [String(y.rollup)])).rows[0]?.value;
                const now = await at(null), d0 = await at(`date('now')`), d1 = await at(`date('now', '-1 day')`);
                const diff = (a, b) => (a == null || b == null || Number(a) < Number(b)) ? null : Number(a) - Number(b);
                out.today = diff(now, d0); out.yesterday = diff(d0, d1);
              } else if (y?.sql) {
                const r0 = (await db.query(String(y.sql))).rows[0] || {};
                out.today = r0.today ?? null; out.yesterday = r0.yesterday ?? null;
              } else out.error = 'not a counter rollup or sql';
            } catch (e) { out.error = String(e.message || e).slice(0, 160); }
            out.ms = Date.now() - t0;
            row.yield.push(out);
          }
          try { row.wall = JSON.parse(await meta(`${prefix}wall`) || 'null'); } catch { row.wall = { raw: true }; }
          const ac = await meta(raw.collection?.autocollectKey);
          row.autocollect = ac == null ? null : (ac === '1' || ac === 'true');
          const wc = await meta(raw.collection?.workerCountKey);
          row.workerCount = raw.collection?.workerCountKey ? (Number(wc) || 1) : null;
          apps.push(row);
        }
        result = { now: new Date().toISOString(), apps,
                   build: await meta('running_build_sha'), migrationBlocked: await meta('engine_migration_blocked') };
        break;
      }

      case 'scraper:gallery': {
        // APP GALLERY (#37/10, the maintainer 12-15): each installed app's manifest `gallery` block (name, tagline,
        // description, category, icon path) and its icon as a data URL, read from the installed tree. checkoutScraper is
        // cached per sha, so a repeat call costs one scraper read. Apps without a gallery block still come back (name
        // and description from the scraper row) so the page can show every app.
        const rows = (await db.query(`SELECT id, name, description, enabled, COALESCE(user_disabled, 0) AS user_disabled, installed_sha FROM scraper WHERE id <> 'engine' ORDER BY id`)).rows;
        const out = [];
        // CACHED PER (slug, installed sha) (12-16): every call re-read each app's tree and re-encoded its logo, 34 apps in
        // 4.2 s / 317 KB on a dev host, slow enough that the remote dashboard's relay gave up and the page showed no gallery.
        // The gallery block and logo only change with the installed sha, so they are computed once per sha.
        const gcache = (globalThis.__galleryCache ||= new Map());
        for (const r of rows) {
          const item = { slug: r.id, enabled: !!r.enabled, userDisabled: !!r.user_disabled, name: r.name || r.id, description: r.description || '', gallery: null, icon: null };
          const ck = r.id + '@' + (r.installed_sha || '');
          const hit = gcache.get(ck);
          if (hit) { item.gallery = hit.gallery; item.icon = hit.icon; item.domains = hit.domains; item.sharing = hit.sharing; out.push(item); continue; }
          try {
            if (r.installed_sha) {
              const co = await checkoutScraper(db, r.id);
              const g = co.manifest?.gallery;
              // DOMAINS (the maintainer 12-16: "a list of domains covered by each app sans the www. or api."): the sites the
              // app captures from, from its userScript host globs (manifest match.hosts, the capture gate), reduced to the
              // registrable domain (two labels, three under a second-level suffix such as co.il).
              const SL2 = /^(co|org|net|ac|gov|muni|k12|com|edu)\.[a-z]{2}$/;
              const doms = new Set();
              for (const h of (co.manifest?.match?.hosts || co.manifest?.collector?.matches || [])) {
                const host = String(h).replace(/^[^:]*:\/\//, '').replace(/\/.*$/, '').replace(/^\*\.?/, '').toLowerCase();
                const parts = host.split('.').filter(Boolean);
                if (parts.length < 2 || parts.some((x) => x.includes('*'))) continue;
                const n = parts.length >= 3 && SL2.test(parts.slice(-2).join('.')) ? 3 : 2;
                doms.add(parts.slice(-n).join('.'));
              }
              item.domains = [...doms].sort();
              try { const sh = appSharing(co); item.sharing = { usesP2p: sh.usesP2p, private: sh.private, shared: sh.tables.filter((x) => x.shared).map((x) => x.table) }; } catch {}
              if (g && typeof g === 'object') {
                item.gallery = { name: String(g.name || ''), tagline: String(g.tagline || ''), description: String(g.description || ''), category: String(g.category || '') };
                const f = g.icon ? co.files.get(String(g.icon)) : null;
                if (f && f.length && f.length < 256 * 1024) {
                  let s = ''; for (let i = 0; i < f.length; i += 0x8000) s += String.fromCharCode.apply(null, f.subarray(i, i + 0x8000));
                  const ext = String(g.icon).split('.').pop().toLowerCase();
                  item.icon = `data:${ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png'};base64,${btoa(s)}`;
                }
              }
            }
            gcache.set(ck, { gallery: item.gallery, icon: item.icon, domains: item.domains || [], sharing: item.sharing || null });
          } catch (e) { item.error = String(e?.message || e).slice(0, 120); }
          out.push(item);
        }
        // OFFERED BY PEERS (#37/10 phase 2, the maintainer's scope 12-15: "installed + offered by peers"). Every app a
        // peer advertised in the last 30 days, with how many peers offer it (counted by display name: a peer's id rotates, so ids
        // overcount, 271 ids for one peer on 12-16); one that is not on this install yet comes
        // back as offered:true (its peers' ids so the page can install it from one). Auto-install usually imports an
        // offered app within minutes, and its full card (logo, text) then comes from the imported tree above.
        try {
          const have = new Set(out.map((a) => a.slug));
          const offered = (await db.query(`SELECT slug, COUNT(DISTINCT COALESCE(display_name, peer_id)) AS peers, (SELECT group_concat(peer_id) FROM (SELECT peer_id FROM p2p_peer_scrapers q WHERE q.slug = p.slug ORDER BY last_seen DESC LIMIT 5)) AS peer_ids FROM p2p_peer_scrapers p WHERE slug <> 'engine' AND last_seen > datetime('now', '-30 days') GROUP BY slug ORDER BY slug`)).rows;
          for (const o of offered) {
            const n = Number(o.peers) || 0;
            const mine = out.find((a) => a.slug === o.slug);
            if (mine) { mine.peers = n; continue; }
            if (have.has(o.slug)) continue;
            out.push({ slug: o.slug, offered: true, peers: n, peerIds: String(o.peer_ids || '').split(',').filter(Boolean), enabled: false, userDisabled: false, name: o.slug, description: '', gallery: null, icon: null });
          }
        } catch (e) { /* peer table missing on a fresh install: the installed list stands */ }
        // DEVELOPERS (#1164): every committer of each installed app, verified through GitHub signing keys or not, and
        // whether the user trusts them; `trustDecided` false = the first enable asks (an app already in use is recorded).
        for (const item of out) {
          if (item.offered || item.error) continue;
          try {
            // Decide first: an app in use is recorded with its current developers trusted ('existing'), and the list
            // read after it shows that (read before, the first view said "not trusted" for a developer it had just trusted).
            item.trustDecided = await appTrustDecided(db, item.slug);
            const devs = await appDevelopers(db, item.slug);
            item.developers = devs.map((d) => ({ id: d.id, label: d.label, verified: d.verified, github: d.github, emails: d.emails, commits: d.commits, signed: d.signed, bad: d.bad, trusted: d.trusted, trustedAll: d.trustedAll }));
          } catch (e) { item.developersError = String(e?.message || e).slice(0, 120); }
        }
        result = { apps: out };
        break;
      }

      case 'scraper:list-summaries': {
        // Repo summaries for all registered repos. 'engine' is the RUNTIME's own repo (for
        // autoupdate/genealogy), NOT an installable app — flag it isEngine:true so the UI
        // never offers enable/disable/collect on it. Apps (everything else) get app controls.
        const all = await db.query(`SELECT id, enabled FROM scraper`);
        // A "private": true app (#1158/1) shares no data over P2P: the dashboard leaves out its P2P tab.
        let priv = new Set();
        try { priv = new Set(((await db.query(`SELECT app FROM app_private`)).rows || []).map((r) => r.app)); } catch {}
        const summaries = [];
        for (const row of all.rows) {
          const s = await repoSummary(db, row.id);
          // Carry `enabled` so P2P advertising can exclude disabled apps (a disabled app is
          // invisible to peers — neither code nor data advertised). The LOCAL dashboard still
          // lists all repos (it needs disabled ones to offer re-enable); the P2P catalog filters.
          if (s) { s.isEngine = (row.id === 'engine'); s.enabled = !!row.enabled; s.private = priv.has(row.id); summaries.push(s); }
        }
        result = { scrapers: summaries };
        break;
      }

      case 'scraper:export-bundle': {
        // Full git store (objects + refs) for sending to a peer (#30).
        result = await exportBundle(db, payload.slug, { publicOnly: !!payload.publicOnly });
        break;
      }

      // v2 bundles in bounded parts (#20/2 item 4b): see scraper-git.js INCREMENTAL BUNDLES.
      case 'scraper:object-index': { result = await objectIndex(db, payload.slug); break; }
      case 'scraper:export-plan': { result = await exportBundlePlan(db, payload.slug, payload.have || [], { publicOnly: !!payload.publicOnly }); break; }
      case 'scraper:export-objects': { result = { objects: await exportObjects(db, payload.scraperId, payload.shas || []) }; break; }
      case 'scraper:import-objects': { result = await importObjectsPart(db, payload.scraperId, payload.objects || []); break; }

      case 'scraper:import-bundle': {
        // Ingest a peer's bundle into the DB git store. Registers the scraper DISABLED
        // (consent/enable is #31, not an automatic effect of receiving).
        result = await importBundle(db, payload.bundle, { sourceKind: 'peer', sourceRef: payload.peerId || null });
        log('scraper', `imported bundle ${result.slug}@${String(result.head).slice(0,8)}: ${result.objImported}/${result.totalObjects} new objects${result.newlyRegistered ? ' (newly registered, disabled)' : ''}${result.refsKept?.length ? `; refused (not forward): ${result.refsKept.join(', ')}` : ''}${result.refCheckError ? `; PER-REF CHECK FAILED, refs as imported: ${result.refCheckError}` : ''}${result.heldForTrust ? `; HELD for developer trust (Apps > Updates): ${result.heldForTrust.error ? 'check failed: ' + result.heldForTrust.error : 'untrusted ' + result.heldForTrust.untrusted.join(', ')}` : ''}`);
        break;
      }

      // APP DEVELOPER TRUST (#1164). The first-enable prompt's content, the user's answers, and the update gate.
      case 'scraper:developers': {
        const devs = await appDevelopers(db, payload.slug);
        let sharing = null;
        if (payload.slug !== 'engine') try { sharing = appSharing(await checkoutScraper(db, payload.slug)); } catch (e) { sharing = { error: String(e?.message || e) }; }
        result = { slug: payload.slug, developers: devs, trustDecided: await appTrustDecided(db, payload.slug, devs), sharing };
        break;
      }
      // THE TRUST SCREEN (#1220): committers, grants and peers that lost code trust. code-distrust: { id, entry } sets or
      // (entry null) restores one peer; without id it only reads.
      case 'scraper:trust-overview': { result = { ...(await trustOverview(db)), signers: pinnedSignerKeys().map((s) => s.principal) }; break; }
      case 'scraper:code-distrust': { result = { peers: payload.id ? await setCodeDistrust(db, String(payload.id), payload.entry || null) : await codeDistrust(db) }; break; }
      case 'scraper:dev-trust-set': { result = await setDevTrust(db, payload.slug, payload.answers || [], { decided: payload.decided !== false }); break; }
      // ENGINE UPDATES HELD FOR DEVELOPER TRUST (#1164/1; importBundle holds them, the Updates tab decides).
      case 'scraper:engine-update-pending': {
        const raw = (await db.query(`SELECT value FROM _meta WHERE key = 'engine_update_pending'`)).rows?.[0]?.value;
        let p = null; try { p = raw ? JSON.parse(raw) : null; } catch {}
        const inst = (await db.query(`SELECT installed_sha FROM scraper WHERE id = 'engine'`)).rows?.[0]?.installed_sha || null;
        if (p && p.head === inst) { await db.query(`DELETE FROM _meta WHERE key = 'engine_update_pending'`); p = null; }
        if (p) {   // trust as it is now (the user may have trusted someone since)
          const t = new Set(((await db.query(`SELECT dev FROM dev_trust WHERE app IN ('engine', '*')`)).rows || []).map((r) => r.dev));
          p.developers = (p.developers || []).map((d) => ({ ...d, trusted: t.has(d.id) }));
          p.installed = inst;
        }
        result = { pending: p };
        break;
      }
      case 'scraper:engine-update-apply': {
        const raw = (await db.query(`SELECT value FROM _meta WHERE key = 'engine_update_pending'`)).rows?.[0]?.value;
        const p = raw ? JSON.parse(raw) : null;
        if (!p || (payload.head && payload.head !== p.head)) throw new Error('that engine update is no longer waiting');
        if (Array.isArray(payload.answers) && payload.answers.length) await setDevTrust(db, 'engine', payload.answers, { decided: false });
        result = await applyHeldEngineUpdate(db, p);
        await db.query(`DELETE FROM _meta WHERE key = 'engine_update_pending'`);
        log('scraper', `engine update ${String(p.head).slice(0, 8)} applied by the user: refs ${result.written.join(', ') || 'none'}${result.refused.length ? `; not forward, kept ours: ${result.refused.join(', ')}` : ''}${result.advanced ? '' : '; installed engine unchanged (not a continuation)'}`);
        break;
      }
      case 'scraper:engine-update-decline': {
        const raw = (await db.query(`SELECT value FROM _meta WHERE key = 'engine_update_pending'`)).rows?.[0]?.value;
        const p = raw ? JSON.parse(raw) : null;
        if (p?.head) await db.query(`INSERT INTO _meta (key, value) VALUES ('engine_update_declined', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [p.head]);
        await db.query(`DELETE FROM _meta WHERE key = 'engine_update_pending'`);
        result = { ok: true, declined: p?.head || null };
        break;
      }
      case 'scraper:dev-trust-check': { result = await devTrustCheck(db, payload.slug, payload.head); break; }
      case 'scraper:enable': {
        // Consent step (#31): enable a (received, disabled) scraper → instantiate its
        // package (#28: apply schema/config) and flip enabled=1. The SW's register-
        // collectors alarm then registers its collector (#29) on the next tick (≤60s),
        // and capture/snapshot/seed flow for it. This is the only place peer code goes
        // live, and only when explicitly invoked.
        const inst = await instantiateScraper(db, payload.slug, log);
        // Enable clears user_disabled: an explicit enable IS user intent to run it.
        await db.query(`UPDATE scraper SET enabled = 1, user_disabled = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [payload.slug]);
        try { await refreshSnapshotTables(db); } catch {}  // register the newly-enabled app's snapshot tables
        log('scraper', `enabled ${payload.slug}@${String(inst.sha).slice(0,8)} — collector will register on next heartbeat`);
        await recordCodeEvent(db, { slug: payload.slug, action: 'enable', toHead: inst.sha, result: 'ok' });
        result = { ok: true, slug: payload.slug, sha: inst.sha, applied: inst.applied };
        break;
      }

      case 'scraper:disable': {
        // scraper:disable is ONLY reached via the dashboard UI (p2p:disable-scraper) — always
        // a deliberate user action. Stamp user_disabled=1 so P2P auto-enable won't override it.
        await db.query(`UPDATE scraper SET enabled = 0, user_disabled = 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [payload.slug]);
        log('scraper', `disabled ${payload.slug}`);
        result = { ok: true, slug: payload.slug };
        break;
      }

      case 'scraper:export-graph': {
        // Cheap commit-DAG skeleton for genealogy analysis (no objects).
        result = await exportGraph(db, payload.slug, { publicOnly: !!payload.publicOnly });
        break;
      }

      case 'scraper:analyze-genealogy': {
        // Relate a local scraper to a supplied remote graph (ahead/behind/diverged + base).
        result = await analyzeGenealogy(db, payload.slug, payload.remoteGraph);
        break;
      }

      case 'scraper:clone': {
        // Install a received bundle as a NEW local slug. fork=false keeps origin
        // identity (same repo, new name); fork=true mints an independent repo.
        const r = await cloneScraper(db, payload.bundle, payload.asSlug, {
          fork: !!payload.fork, tablePrefix: payload.tablePrefix || null,
          sourceKind: payload.sourceKind || 'peer', sourceRef: payload.sourceRef || null,
        });
        log('scraper', `cloned → '${r.slug}' (${r.mode}, scraperId=${r.scraperId}) @${String(r.head).slice(0,8)}: ${r.objImported} objects`);
        await recordCodeEvent(db, { peerId: payload.sourceRef, slug: r.slug, scraperId: r.scraperId, action: r.mode === 'fork' ? 'fork' : 'clone', toHead: r.head, objects: r.objImported, result: 'ok' });
        result = r;
        break;
      }

      case 'scraper:head-contains': {
        // Is payload.sha the installed head or an ancestor of it (see headContains)? Read-only.
        result = await headContains(db, payload.slug, payload.sha);
        break;
      }

      case 'scraper:missing-commits': {
        // Commits behind the installed head that the store lacks (see missingCommits). Read-only.
        result = await missingCommits(db, payload.slug);
        break;
      }

      case 'scraper:merge': {
        // Merge a peer bundle into local `slug`. Returns conflicts (diverged, unresolved)
        // or a completed merge. On a completed merge of an ENABLED app, re-instantiate so
        // the new schema/config applies. when = epoch seconds for the merge commit.
        const when = Math.floor(Date.now() / 1000);
        // payload.branch (e.g. 'refs/heads/master', from auto-pull) merges into that branch; the app is re-instantiated
        // only when installed_sha moved with it (r.installed), never for a master that moved under an installed dev.
        const r = await mergeScraper(db, payload.slug, payload.bundle, { when, message: payload.message || null, branch: payload.branch || null, auto: !!payload.auto });
        if (r.installed === false && (r.status === 'merged' || r.status === 'fast-forward')) {
          log('scraper', `merge ${payload.slug}: ${payload.branch} moved to ${String(r.head).slice(0, 8)}; the installed ${String((await db.query(`SELECT installed_sha FROM scraper WHERE id = $1`, [payload.slug])).rows[0]?.installed_sha).slice(0, 8)} is another branch and stays (merge master into it to run it)`, 'warn');
        } else if (r.status === 'merged' || r.status === 'fast-forward') {
          const en = await db.query(`SELECT enabled FROM scraper WHERE id = $1`, [payload.slug]);
          if (en.rows[0]?.enabled) { try { await instantiateScraper(db, payload.slug, log); } catch (e) { log('scraper', `re-instantiate after merge failed: ${e.message}`, 'error'); } }
        }
        if (r.backfilled) log('scraper', `merge ${payload.slug}: stored ${r.backfilled} missing object(s) from the peer bundle (head unchanged)`, 'warn');
        log('scraper', `merge ${payload.slug}: ${r.status}${r.relation ? ' ('+r.relation+')' : ''}${r.conflicts ? ' '+r.conflicts.length+' conflicts' : ''}${r.head ? ' @'+String(r.head).slice(0,8) : ''}`);
        await recordCodeEvent(db, { peerId: payload.peerId, peerLabel: payload.peerLabel, slug: payload.slug, action: payload.auto ? 'auto-pull' : 'merge', fromHead: r.ourHead || null, toHead: r.head || null, relation: r.relation, conflicts: r.conflicts ? r.conflicts.length : null, result: r.status });
        result = r;
        break;
      }

      case 'scraper:resolve-merge': {
        // Finalize a diverged merge with per-path resolutions {path: 'ours'|'theirs'|{blobHex}}.
        const when = Math.floor(Date.now() / 1000);
        const r = await finalizeMerge(db, payload.slug, payload.bundle, payload.resolutions || {}, { when, message: payload.message || null, branch: payload.branch || null });
        if (r.status === 'merged' && r.installed !== false) {
          const en = await db.query(`SELECT enabled FROM scraper WHERE id = $1`, [payload.slug]);
          if (en.rows[0]?.enabled) { try { await instantiateScraper(db, payload.slug, log); } catch (e) { log('scraper', `re-instantiate after merge failed: ${e.message}`, 'error'); } }
        }
        log('scraper', `resolve-merge ${payload.slug}: ${r.status}${r.head ? ' @'+String(r.head).slice(0,8) : ''}`);
        await recordCodeEvent(db, { peerId: payload.peerId, slug: payload.slug, action: 'merge', toHead: r.head || null, relation: r.relation, conflicts: r.resolved ?? null, result: r.status });
        result = r;
        break;
      }

      case 'scraper:export-devenv': {
        // Full git working dir (working tree + reconstructed .git/) for the "Download
        // dev env" zip. Returns files as [{path, hex}] (binary over the JSON channel).
        const co = await checkoutScraperWithGit(db, payload.slug || 'engine');
        const _HEX = [];
        for (let i = 0; i < 256; i++) _HEX.push(i.toString(16).padStart(2, '0'));
        const toHex = (b) => { let s = ''; for (let i = 0; i < b.length; i++) s += _HEX[b[i]]; return s; };
        const files = [];
        for (const [path, bytes] of co.files) files.push({ path, hex: toHex(bytes) });
        result = { sha: co.sha, files };
        break;
      }

      case 'scraper:package-consumer-zip': {
        // BUILDLESS consumer-zip source: the dist/ working tree of the DB-STORE engine repo at its
        // current HEAD — NOT the running dist (chrome.runtime.getURL). This is what lets a peer that
        // RECEIVED a newer engine over P2P produce a loadable zip carrying that new code with NO
        // build step (the engine repo now commits its built dist/, mirroring how apps commit their
        // bundles). checkoutScraper materializes the full working tree from the commit; we keep only
        // dist/* and strip the prefix so the returned files are at the extension ROOT (an unpacked
        // extension loads dist/ contents as the root). files.json lives inside dist/ so it comes along.
        // THE BUILD BRANCH (#37/11, 12-16): the engine's source branch has no dist/ any more; the built extension for an
        // engine sha is the commit on refs/heads/build whose "Engine-Sha:" names it (tools/publish-build.sh). Package that
        // build of the NEWEST engine this install holds (installed_sha advances when a newer engine arrives over P2P).
        // NO MATCH = PACKAGE THE NEWEST BUILD THAT IS HERE (12-17). Refusing left a consumer with no way to make any zip
        // for a day: it held engine X but never received X's build, and every download said "has not reached this install
        // yet". Now the zip is the newest build this install holds (it says which engine that is, and that X's build is
        // still missing); only a store with no build at all is refused.
        let oid = payload.oid || null, builtFor = null, stamp = null, wanted = null;
        if (!oid && (payload.slug || 'engine') === 'engine') {
          wanted = (await db.query(`SELECT installed_sha FROM scraper WHERE id = 'engine'`)).rows?.[0]?.installed_sha || null;
          let br = await engineBuildRef(db, 'engine', wanted);
          if (!(br.sha && br.builtFor)) br = await engineBuildRef(db, 'engine');
          if (br.sha && br.builtFor) { oid = br.sha; builtFor = br.builtFor; stamp = br.stamp || null; }
          if (!oid) throw new Error('this install holds no published build of the engine yet; one comes over P2P with the engine from a peer that published it');
        }
        const co = await checkoutScraper(db, payload.slug || 'engine', oid);
        const _HEX = [];
        for (let i = 0; i < 256; i++) _HEX.push(i.toString(16).padStart(2, '0'));
        const toHex = (b) => { let s = ''; for (let i = 0; i < b.length; i++) s += _HEX[b[i]]; return s; };
        const files = [];
        for (const [path, bytes] of co.files) {
          if (!path.startsWith('dist/')) continue;      // only the built extension, not src/
          files.push({ path: path.slice('dist/'.length), hex: toHex(bytes) });
        }
        if (!files.length) throw new Error(`engine repo @${String(co.sha).slice(0, 8)} has no dist/ — commit the built dist into the engine repo (./build.sh then git add -A) before packaging`);
        result = { sha: builtFor || co.sha, buildSha: co.sha, files, stamp,
                   wanted, exact: !wanted || builtFor === wanted };
        break;
      }

      case 'scraper:commit-time': {
        // For the update banner (12-16): when was the available engine committed? Compared with the running build's stamp,
        // so an engine OLDER than the running build (a reinstall from a newer zip) is never offered as an update.
        // buildStamp: the Build-Stamp of the published build of that engine, when one is here. A release whose only change
        // is outside the built files (the GitHub sync's .public-export.json) is published with the SAME stamp as the build
        // already running, so the banner can tell it is the same extension and not offer it (12-17, #12623).
        let buildStamp = null;
        try { const br = await engineBuildRef(db, payload.scraperId || 'engine', payload.sha); if (br.builtFor === payload.sha) buildStamp = br.stamp || null; } catch {}
        result = { ms: await commitTimeMs(db, payload.scraperId || 'engine', payload.sha), buildStamp };
        break;
      }

      case 'scraper:self-identity': {
        // This peer's STABLE identity (displayName, persisted in _meta as 'p2p_display_name').
        // Used by the consumer-zip download to pre-seed a peer-wide auto-pull whitelist row on
        // the recipient, keyed by THIS peer's label — so the fresh install auto-pulls + enables
        // all our enabled apps on first P2P connect. displayName is set by ensureDisplayName()
        // at P2P boot; if the download happens before that, we return null and the caller warns.
        const r = await db.query(`SELECT value FROM _meta WHERE key='p2p_display_name'`);
        result = { displayName: r.rows[0]?.value || null };
        break;
      }

      case 'scraper:list-enabled': {
        // Slugs of currently-enabled, not-user-disabled APPS — the set the download zips bundle
        // (consumer: advertise for auto-pull; dev-env: pre-populate apps/<slug>/ with the repo).
        // EXCLUDE 'engine': it's the root repo, not an app — dev-env already ships it at the zip
        // root, and it must never be auto-installed as an app on a consumer.
        const r = await db.query(
          `SELECT id AS slug, scraper_id, table_prefix FROM scraper
             WHERE enabled = 1 AND COALESCE(user_disabled, 0) = 0 AND id <> 'engine' ORDER BY id`);
        result = { apps: r.rows };
        break;
      }

      // Consent model (#185 plan 13.2): pending untrusted update candidates and the card for one of them.
      case 'scraper:update-candidates': {
        const list = await listUpdateCandidates(db);
        result = { candidates: payload.cards ? await Promise.all(list.map(async (c) => { try { return await updateCandidate(db, c.slug, c.ref); } catch (e) { return { ...c, error: e.message }; } })) : list };
        break;
      }
      case 'scraper:update-card': { result = await updateCandidate(db, payload.slug, payload.ref); break; }
      case 'scraper:pinned-signers': { result = { signers: pinnedSignerKeys() }; break; }
      case 'identity:get': { const k = await getInstanceKey(); result = { fp: k.fp, pub: k.pub, created: k.created }; break; }   // #884/2
      // APP PAGES SIGN ROWS (#884/3): { table, row } -> { fp, pub, sig } for a table that declares signedRows. Only the
      // declared fields are signed, bound to the table (signedRowObject's _ctx), so a page can never get a signature
      // usable as the catalog status or for another table. { } -> { fp, pub }: this instance's identity.
      case 'scraper:identity': { const k = await getInstanceKey(); result = { fp: k.fp, pub: k.pub, enc_pub: k.enc?.pub || null }; break; }
      // PRIVATE MESSAGES (#884/3/1). pm-seal { to: [{fp, enc_pub}], msg: {to_fp, body, reply_to?, created_at} }: signs the
      // inner message (from this instance, _ctx 'pm') and seals it to every recipient AND to this instance (sent box).
      // pm-open { sealed }: opens our slot, checks the inner signature; { inner, verified } or { inner: null }.
      case 'scraper:pm-seal': {
        const k = await getInstanceKey();
        const m = payload.msg || {};
        const inner = { _ctx: 'pm', from_fp: k.fp, from_pub: k.pub, to_fp: String(m.to_fp || ''), body: String(m.body || ''),
                        reply_to: m.reply_to || null, created_at: String(m.created_at || new Date().toISOString()) };
        const to = (Array.isArray(payload.to) ? payload.to : []).filter((r) => r && r.fp && r.enc_pub).map((r) => ({ fp: String(r.fp), encPub: String(r.enc_pub) }));
        if (!to.length) throw new Error('scraper:pm-seal: no recipient with an encryption key');
        const sig = await signObject(k, inner);
        const sealed = await sealFor([...to, { fp: k.fp, encPub: k.enc.pub }], JSON.stringify({ inner, sig }));
        result = { from_fp: k.fp, from_pub: k.pub, sealed }; break;
      }
      case 'scraper:pm-open': {
        const k = await getInstanceKey();
        const text = await openSealed(k, payload.sealed || {});
        if (text == null) { result = { inner: null }; break; }
        let o = null; try { o = JSON.parse(text); } catch {}
        const inner = o?.inner || null;
        const verified = !!inner && inner._ctx === 'pm' && (await fingerprint(inner.from_pub)) === inner.from_fp && await verifyObject(inner.from_pub, inner, o.sig);
        result = { inner, verified }; break;
      }
      case 'scraper:sign-row': {
        const obj = signedRowObject(String(payload.table || ''), payload.row || {});
        if (!obj) throw new Error(`scraper:sign-row: ${payload.table} does not declare signedRows`);
        const k = await getInstanceKey(); result = { fp: k.fp, pub: k.pub, sig: await signObject(k, obj) }; break;
      }
      case 'identity:sign': { const k = await getInstanceKey(); result = { fp: k.fp, pub: k.pub, sig: await signObject(k, payload.obj) }; break; }
      case 'scraper:update-keep': { result = await keepCandidate(db, payload.slug, payload.sha); break; }
      case 'scraper:update-purge': { result = await purgeCandidate(db, payload.slug, payload.ref); break; }
      case 'scraper:update-ignored': { result = { ignored: await isIgnoredUpdate(db, payload.slug, payload.sha) }; break; }

      case 'scraper:fetch-peer-branch': {
        // Pull a peer's repo into our local store as refs/remotes/<remote>/<branch>.
        const r = await fetchPeerAsBranch(db, payload.localSlug, payload.bundle, payload.remoteName, { branch: payload.branch || 'master' });
        log('scraper', `fetched peer '${r.remote}' into ${r.localSlug} → ${r.ref}@${String(r.head).slice(0,8)} (${r.objImported} new objs)`);
        await recordCodeEvent(db, { peerId: payload.peerId, peerLabel: payload.remoteName, slug: r.localSlug, scraperId: r.scraperId, action: 'pull-branch', toHead: r.head, objects: r.objImported, result: 'ok' });
        result = r;
        break;
      }

      case 'scraper:list-peer-scrapers': {
        // Persisted peer git seeds (for the Apps screen — offline-visible).
        const r = await db.query(
          `SELECT peer_id, slug, scraper_id, head, object_count, display_name, first_seen, last_seen
             FROM p2p_peer_scrapers ORDER BY last_seen DESC`);
        result = { peerScrapers: r.rows };
        break;
      }

      case 'scraper:runtimes': {
        // Enabled scrapers' runtime descriptors (manifest + collector code) so the SW
        // can register collectors and configure capture FROM the package (#29). The DB
        // scraper package is the only source (no build-glob fallback).
        result = { runtimes: await enabledScraperRuntimes(db) };
        break;
      }

      case 'scraper:dashboard-bundle': {
        // The REQUESTED app's dashboard bundle (self-contained JS) from ITS DB package — the
        // sandboxed host evals it. Engine ships no UI; the app carries it. MUST honor
        // payload.slug: the shell asks per-app when you switch tabs. Falling back to
        // resolveActiveDashboard (first enabled app with a dashboard) would render yad2's UI
        // under the Facebook tab when Facebook ships no dashboard. When the requested app has
        // none, answer { none: true } so the shell shows a placeholder, not a stale sibling app.
        // NOT an error (2026-11-30): since the UI shell (#431 step 1) every app has an Overview tab, and
        // tiktok/lastminute/daka90 ship no dashboard by design; reporting that as an error put three
        // false UI ERRORS in front of the maintainer on the first visit.
        const { resolveDashboardBundle, resolveActiveDashboard } = await import('./scraper-runtime.js');
        const b = payload.slug
          ? await resolveDashboardBundle(db, payload.slug)
          : await resolveActiveDashboard(db);
        result = b || { none: true, slug: payload.slug || null };
        break;
      }

      case 'scraper:compute-config': {
        // Enabled apps' COMPUTE config (jobs + cadence + model manifest), for the offscreen compute
        // framework to schedule incremental ticks. No code here — the framework fetches it lazily.
        const { computeAppsConfig } = await import('./scraper-runtime.js');
        result = { apps: await computeAppsConfig(db) };
        break;
      }

      case 'scraper:compute-bundle': {
        // The REQUESTED app's compute bundle (self-contained JS) from its DB package — the compute
        // sandbox evals it. Returns { code, slug, manifest, compute, sha } or an error.
        const { resolveComputeBundle } = await import('./scraper-runtime.js');
        const b = await resolveComputeBundle(db, payload.slug, payload.kind === 'parsers' ? 'parsers' : 'compute');
        result = b || { error: `app '${payload.slug || '(none)'}' ships no compute bundle` };
        break;
      }

      case 'scraper:collection-config': {
        // Active-collection config for the offscreen orchestrator: per enabled app, its
        // effort table + base URL (manifest-derived — no hardcoded yad2_collection_effort
        // / yad2.co.il). The orchestrator queries each effortTable and opens baseUrl tabs.
        // (Uses the scraper: prefix so the SW/offscreen relay forwards it.)
        const rts = await enabledScraperRuntimes(db);
        // tablePrefix (2026-10-08): the SW's stale-collector check reads `${tablePrefix}collector_diag`;
        // without it every app resolved to a bare `collector_diag` → "no such table" every 3 min, and the
        // check silently skipped every app — a collector wedged on a bounced homepage was never re-homed.
        result = { apps: rts.map(r => ({ slug: r.slug, tablePrefix: r.manifest?.tablePrefix || '', ...(r.manifest?.collection || {}) })).filter(a => a.effortTable) };
        break;
      }

      case 'snap:dump': {
        if (_dumpInFlight) { result = { error: 'a seed dump is already in progress' }; break; }
        _dumpInFlight = true;
        try {
          const onProgress = (p) => self.postMessage({ type: 'snap:progress', ...p });
          result = await snapshotDump(db, payload.tables, payload.timeRange, log, onProgress, yieldLock);
        } finally {
          _dumpInFlight = false;
        }
        break;
      }

      case 'snap:analyze': {
        const onProgress = (p) => self.postMessage({ type: 'snap:progress', ...p });
        result = await snapshotAnalyze(db, payload.filenames, log, onProgress, { keepFiles: !!payload.keepFiles, yieldLock, compareOnly: !!payload.compareOnly, fromPeer: !!payload.fromPeer });
        break;
      }

      case 'snap:ingest': {
        if (_ingestInFlight || _ingestSessionsLive.size) { result = { error: 'an ingest is already in progress' }; break; }
        _ingestInFlight = true;
        try {
          const onProgress = (p) => self.postMessage({ type: 'snap:progress', ...p });
          result = await snapshotIngest(db, payload.filenames, payload.opts, log, onProgress, payload.provenance, yieldLock);
        } finally {
          _ingestInFlight = false;
        }
        break;
      }

      // Streaming ingest (no OPFS staging): the dashboard decodes the file and posts row
      // batches. begin → N× batch → end. Up to INGEST_SESSIONS_MAX sessions (see the guards at the top).
      case 'snap:ingest-batch-begin': {
        if (_ingestInFlight || _ingestSessionsLive.size >= INGEST_SESSIONS_MAX) { result = { error: 'an ingest is already in progress' }; break; }
        _ingestSessionsLive.add(payload.sessionId);
        ingestBatchBegin(payload.sessionId, payload.opts, payload.provenance);
        result = { ok: true };
        break;
      }
      case 'snap:ingest-batch': {
        const onProgress = (p) => self.postMessage({ type: 'snap:progress', ...p });
        result = await ingestBatch(db, payload.sessionId, payload.rows, log, onProgress, yieldLock);
        break;
      }
      case 'snap:ingest-batch-end': {
        try {
          result = await ingestBatchEnd(db, payload.sessionId);
        } finally {
          _ingestSessionsLive.delete(payload.sessionId);
        }
        break;
      }
      case 'snap:ingest-batch-abort': {
        ingestBatchAbort(payload.sessionId);
        _ingestSessionsLive.delete(payload.sessionId);
        result = { ok: true };
        break;
      }

      case 'snap:run': {
        // NOTE: snap:run is handled EARLIER, OUTSIDE the blanket lock (see above) so it can yield
        // the DB between tables. This case remains only as a guard — reaching it would mean the
        // early handler was removed, which would silently reintroduce the capture-killing wedge.
        result = { error: 'snap:run must be handled outside the blanket lock' };
        break;
      }

      case 'snap:history': {
        // Past snapshot runs for the Snapshots status UI. Most-recent first. tables_json /
        // materialized_json are parsed for the client. limit defaults to 50.
        const lim = Math.min(Number(payload.limit) || 50, 500);
        let rows = [];
        try {
          const r = await db.query(
            `SELECT id, started_at, finished_at, duration_ms, trigger, status, total_inserted,
                    tables_json, materialized_json, error
             FROM snapshot_run_history ORDER BY id DESC LIMIT ${lim}`
          );
          rows = (r.rows || []).map(row => ({
            ...row,
            tables: safeJson(row.tables_json),
            materialized: safeJson(row.materialized_json),
          }));
        } catch { /* history table absent on un-migrated DB */ }
        result = { runs: rows };
        break;
      }

      case 'snap:catalog':
        result = await snapshotCatalog(db);
        break;

      case 'snap:tables': {
        // The manifest-derived snapshot table names (+ grouping by owning app). The
        // offscreen uses `tables` to know what to auto-seed; the engine Snapshots view
        // uses `byApp` to group tables/seeds per app. Refresh from manifests first.
        // "p2p": false tables are left out of all three: the offscreen's P2P paths read this, and a table they don't
        // know is never seeded, served or routed (snapshotTablesKeyMeta, isLocalOnlyTable).
        const tables = (await refreshSnapshotTables(db)).filter((t) => !isLocalOnlyTable(t));
        const byApp = snapshotTablesByApp().map((a) => ({ ...a, tables: a.tables.filter((t) => !isLocalOnlyTable(t)) }));
        // keyMeta = per-table declared identity ({name,keyCols,observedAt}); the offscreen
        // seed path (virtual-torrent setSnapshotTables) uses it so seeding is key-agnostic.
        result = { tables, byApp, keyMeta: snapshotTablesKeyMeta() };
        break;
      }

      case 'snap:dump-preview':
        result = await snapshotDumpPreview(db, payload.tables, payload.timeRange);
        break;

      case 'snap:dump-histogram':
        result = await snapshotDumpHistogram(db, payload.table, payload.timeRange, payload.mode, payload.buckets);
        break;

      case 'snap:seed-create':
        result = await seedCreate(db, payload);
        break;

      case 'snap:seed-delete':
        result = await seedDelete(db, payload.seedId);
        break;

      case 'snap:seed-retire':
        result = await seedRetire(db, payload.seedId);
        break;

      case 'snap:seed-list':
        result = await seedList(db);
        break;

      case 'snap:seed-get':
        result = await seedGet(db, payload.seedId);
        break;

      case 'snap:seed-update-meta':
        result = await seedUpdateMeta(db, payload.seedId, payload);
        break;

      case 'snap:seed-set-range':
        result = await seedSetRange(db, payload.seedId, payload);
        break;

      case 'snap:seed-histogram': {
        // OWN LOCK PER STATEMENT (2026-11-29). Since #592 a first chart can outlive this message: after 20 s the caller
        // gets `pending` and the compute goes on in the background. It used to borrow this message's yieldLock, so once
        // the handler had returned (and released), the compute's last pause re-acquired the DB mutex and nobody released
        // it: every later op waited forever (dev-b DB wedges 19:38Z and 23:15Z, ~7 min of capture each, cleared only by a
        // Chrome restart). The message therefore gives up its lock here, each histogram statement takes and releases the
        // mutex itself, and the pause between chunks is a plain sleep with nothing held.
        release();
        release = () => {};
        const lockedDb = { query: async (sql, params) => {
          const rel = await acquireDbLock();
          try { return await db.query(sql, params); } finally { rel(); }
        } };
        result = await seedHistogram(lockedDb, payload.seedId, payload.buckets, (ms) => new Promise((r) => setTimeout(r, ms)));
        break;
      }

      default:
        result = { error: `unknown message type: ${type}` };
    }

    if (result && !result._binary) {
      try {
        result = JSON.parse(JSON.stringify(result));
      } catch (cloneErr) {
        console.error(`[sqlite-worker] result JSON round-trip failed for ${type}: ${cloneErr.message}`);
        result = { error: `result serialization failed: ${cloneErr.message}` };
      }
    }

    if (!result._binary) {
      try {
        const est = JSON.stringify(result).length;
        if (est > 1_000_000) console.warn(`[sqlite-worker] large response (${(est/1e6).toFixed(1)}MB) for ${type}`);
      } catch {}
    }
    try {
      self.postMessage({ __mid: id, ...result });
    } catch (postErr) {
      console.error(`[sqlite-worker] postMessage FAILED for ${type}: ${postErr.message}`);
      self.postMessage({ __mid: id, error: `postMessage failed: ${postErr.message}` });
    }
  } catch (err) {
    // Include the offending SQL head for db:query/db:exec so an error like
    // "no such table: X" identifies the actual query (and thus its caller),
    // not just the message type. The SQL text IS the backtrace here — the
    // worker only executes SQL handed to it over the channel.
    const sqlHead = (type === 'db:query' || type === 'db:exec')
      ? ` | sql: ${String(payload?.sql || '').replace(/\s+/g, ' ').slice(0, 160)}`
      : '';
    log('worker', `error handling ${type}: ${err.message}${sqlHead}`, 'error');
    try {
      self.postMessage({ __mid: id, error: err.message });
    } catch (postErr) {
      console.error(`[sqlite-worker] CRITICAL: error postMessage failed for ${type}: ${postErr.message}`);
    }
  } finally {
    release();
  }
};

async function getStatus() {
  let opfsUsage = null;
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      opfsUsage = est.usage || null;
    }
  } catch {}

  if (!db) {
    return {
      schemaVersion: SCHEMA_VERSION,
      storageBackend: 'opfs-sahpool',
      dbState: 'offline',
      opfsUsage,
      tableCounts: {},
    };
  }

  const tableCounts = {};
  const tableApprox = {};   // name -> true when tableCounts[name] is MAX(rowid), not an exact count
  const tableErrors = {};
  try {
    // SQLite catalog: list user tables (skip internal sqlite_* and the SAH pool).
    const tableResult = await db.query(
      "SELECT name AS tablename FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    // NO FULL COUNT OF A BIG TABLE (2026-11-30). This counted EVERY table with COUNT(*), r included, on
    // each visit to the DB tool: 10-19 s per big yad2 table, minutes in all, on the one connection
    // capture needs. MAX(rowid) is one b-tree seek: tables up to STATUS_EXACT_MAX_ROWID still get an
    // exact COUNT(*) (a cheap scan), bigger ones show MAX(rowid) marked approximate (it also counts
    // deleted rows). Tables WITHOUT ROWID have no cheap size bound at all (yad2_effort_item_day is one, and a
    // COUNT(*) of it took 8 s), so they are not counted: tableCounts null, shown as "not counted".
    const STATUS_EXACT_MAX_ROWID = 100000;
    for (const row of tableResult.rows) {
      const name = String(row.tablename);
      try {
        let top = null;
        try { top = Number((await db.query(`SELECT MAX(rowid) AS m FROM "${name}"`)).rows[0]?.m) || 0; } catch { /* WITHOUT ROWID */ }
        if (top == null) { tableCounts[name] = null; continue; }
        if (top > STATUS_EXACT_MAX_ROWID) {
          tableCounts[name] = top;
          tableApprox[name] = true;
          continue;
        }
        const r = await db.query(`SELECT COUNT(*) AS c FROM "${name}"`);
        tableCounts[name] = Number(r.rows[0]?.c) || 0;
      } catch (e) {
        tableCounts[name] = -1;
        tableErrors[name] = e.message;
      }
    }
  } catch (e) {
    return {
      schemaVersion: SCHEMA_VERSION,
      storageBackend: 'opfs-sahpool',
      dbState: 'error',
      dbError: e.message,
      opfsUsage,
      tableCounts: {},
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    storageBackend: 'opfs-sahpool',
    dbState: 'online',
    opfsUsage,
    tableCounts,
    tableApprox,
    ...(Object.keys(tableErrors).length > 0 ? { tableErrors } : {}),
  };
}

// ---- Dump / Restore ----
// SQLite is a single file, so dump = export bytes, restore = import bytes. No tar,
// no extension reload, no OPFS-handle juggling. The dashboard sends the dump bytes
// in `payload.bytes` (Uint8Array / ArrayBuffer); a dump returns the file bytes.

async function dumpDatabase() {
  log('dump', 'exporting SQLite database file...');
  const bytes = exportDb(db);                 // Uint8Array of the whole .sqlite file
  // GZIP (not zstd): native CompressionStream('gzip') compresses as a STREAM, and
  // restore can decompress it as a STREAM via DecompressionStream('gzip') — peak
  // memory ~one chunk, so multi-GB DBs round-trip without a single giant buffer.
  // (zstd has no native streaming decode in this Chrome — that broke large restores.)
  const cs = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const compressed = new Uint8Array(await new Response(cs).arrayBuffer());
  log('dump', `dump ready: ${(bytes.length / 1e6).toFixed(1)}MB raw, ${(compressed.length / 1e6).toFixed(1)}MB gzip`);
  const ab = compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength);
  return { _binary: true, dump: ab, rawSize: bytes.length, ext: 'sqlite.gz' };
}

// Magic-sniff the first bytes of the staged OPFS dump.
async function peekMagic(file) {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const isZstd = head.length >= 4 && head[0] === 0x28 && head[1] === 0xB5 && head[2] === 0x2F && head[3] === 0xFD;
  const isGzip = head.length >= 2 && head[0] === 0x1F && head[1] === 0x8B;
  // "SQLite format 3\0"
  const SQLITE_MAGIC = [0x53, 0x51, 0x4C, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6F, 0x72, 0x6D, 0x61, 0x74, 0x20, 0x33];
  const isSqlite = SQLITE_MAGIC.every((b, i) => head[i] === b);
  return { isZstd, isGzip, isSqlite };
}

async function restoreDatabase(payload) {
  // The dump file must already be staged in OPFS dumps/yad2-restore-input (the
  // dashboard streamed it there in chunks). We NEVER materialize the whole DB as a
  // single ArrayBuffer — a v8 ArrayBuffer caps well below a multi-GB .sqlite, and
  // zstdify.decompress is one-shot (no streaming), so large compressed dumps can't
  // be inflated in memory either. Instead:
  //   - raw .sqlite  → stream 64MB slices straight from OPFS into importDb()'s
  //                    chunked callback (writes directly to the pool SAH file).
  //   - zstd .zst    → only feasible when the DECOMPRESSED size fits in one buffer
  //                    (small dumps). Large dumps must be supplied raw/uncompressed.
  if (!payload.fromOpfs) {
    // Legacy tiny in-message path retained for completeness.
    const input = payload.dump ?? payload.bytes;
    if (!input) throw new Error('db:restore requires a staged OPFS dump (fromOpfs)');
    let raw = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xB5 && raw[2] === 0x2F && raw[3] === 0xFD) {
      const parts = [...iterFrames(raw)].map((fr) => zDecompress(fr));
      const n = parts.reduce((a, p) => a + p.length, 0); const out = new Uint8Array(n); let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      raw = out;
    }
    try { await db?.close(); } catch {} db = null;
    await importDb(DB_PATH, raw);
    db = await openSqliteDb(DB_PATH, SLOW_OPTS); await runMigrations(db, log); initScheduler(instrumentedDb, log, acquireDbLock);
    log('restore', 'restore complete — DB operational');
    return { ok: true, restored: true };
  }

  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('dumps', { create: false });
  const fh = await dir.getFileHandle('yad2-restore-input', { create: false });
  const file = await fh.getFile();
  const { isZstd, isGzip, isSqlite } = await peekMagic(file);
  const fmt = isGzip ? 'gzip' : isZstd ? 'zstd' : isSqlite ? 'raw sqlite' : 'unknown';
  log('restore', `staged dump: ${(file.size / 1e6).toFixed(1)}MB (${fmt})`);

  // Reject formats we can't handle BEFORE tearing down the live DB, so a failed
  // restore never leaves the worker wedged with db=null.
  if (!isSqlite && !isZstd && !isGzip) {
    throw new Error('staged dump is not a SQLite file, gzip, or zstd stream');
  }

  // A heartbeat so the offscreen watchdog doesn't time out a multi-minute import.
  let _written = 0;
  const heartbeat = (total) => {
    log('restore', `import progress: ${(_written / 1e6).toFixed(0)}/${total ? (total / 1e6).toFixed(0) : '?'}MB`);
    try { self.postMessage({ type: 'snap:progress', op: 'restore', phase: 'import', written: _written, total: total || 0 }); } catch {}
  };

  try { await db?.close(); } catch {}
  db = null;

  try {
    if (isSqlite) {
      // RAW .sqlite → stream 64MB slices straight from OPFS into importDb's chunked
      // callback. No full-file buffer.
      const CHUNK = 64 * 1024 * 1024;
      const total = file.size;
      let pos = 0, lastBeat = 0;
      const next = async () => {
        if (pos >= total) return undefined;
        const end = Math.min(pos + CHUNK, total);
        const buf = new Uint8Array(await file.slice(pos, end).arrayBuffer());
        pos = end; _written = pos;
        if (pos - lastBeat >= 512 * 1024 * 1024) { lastBeat = pos; heartbeat(total); }
        return buf;
      };
      log('restore', `streaming ${(total / 1e6).toFixed(1)}MB raw into pool...`);
      await importDb(DB_PATH, next);
    } else if (isGzip) {
      // GZIP → native streaming decompress (PGlite-parity): pull-decompress the file
      // through DecompressionStream('gzip') and feed each decompressed chunk to
      // importDb's chunked callback. Peak memory ~one chunk, not the whole DB.
      log('restore', 'streaming gzip decompress → pool...');
      const ds = file.stream().pipeThrough(new DecompressionStream('gzip'));
      const reader = ds.getReader();
      let lastBeat = 0;
      const next = async () => {
        const { done, value } = await reader.read();
        if (done) return undefined;
        _written += value.byteLength;
        if (_written - lastBeat >= 512 * 1024 * 1024) { lastBeat = _written; heartbeat(0); }
        return value;
      };
      await importDb(DB_PATH, next);
    } else {
      // ZSTD. Frame-by-frame if multi-frame (peak ~1 frame); single-frame requires the
      // whole decompressed buffer (only safe under the v8 single-ArrayBuffer cap).
      const all = new Uint8Array(await file.arrayBuffer());
      const frames = [...decompressFrames(all)]; // generator handles single/multi-frame
      // decompressFrames already inflated; feed the frames as chunks to importDb.
      let i = 0, lastBeat = 0;
      const next = async () => {
        if (i >= frames.length) return undefined;
        const f = frames[i++]; _written += f.byteLength;
        if (_written - lastBeat >= 512 * 1024 * 1024) { lastBeat = _written; heartbeat(0); }
        return f;
      };
      log('restore', `decompressing zstd (${frames.length} frame(s)) → pool...`);
      await importDb(DB_PATH, next);
    }

    db = await openSqliteDb(DB_PATH, SLOW_OPTS);
    await runMigrations(db, log);
    initScheduler(instrumentedDb, log, acquireDbLock);
  } catch (e) {
    // Restore failed — reopen WHATEVER pool DB exists so the worker isn't wedged
    // offline. (importDb on failure may have left a partial/removed file; opening
    // creates a fresh empty DB which migrations populate. Data loss is bounded to
    // this restore attempt; the user's dump file is untouched and can be retried.)
    log('restore', `restore FAILED: ${e.message} — reopening DB to recover`, 'error');
    try {
      db = await openSqliteDb(DB_PATH, SLOW_OPTS);
      await runMigrations(db, log);
      initScheduler(instrumentedDb, log, acquireDbLock);
    } catch (e2) {
      log('restore', `recovery reopen also failed: ${e2.message}`, 'error');
    }
    throw e;
  }

  try { await dir.removeEntry('yad2-restore-input'); } catch { /* best-effort */ }

  log('restore', 'restore complete — DB operational');
  return { ok: true, restored: true };
}

// ---- Initialization ----

async function init() {
  log('init', 'opening SQLite database on OPFS SAH pool...');
  db = await openSqliteDb(DB_PATH, SLOW_OPTS);   // log any op holding the mutex >= 5s
  log('worker', 'database opened, running migrations...');
  await runMigrations(db, log);

  log('worker', 'starting scheduler...');
  initScheduler(instrumentedDb, log, acquireDbLock);

  // Boot-time: instantiate each enabled scraper from its DB-stored package — check out
  // its tree at installed_sha and apply schema + config using the prefix in its
  // manifest. This is what runs a scraper purely from the DB (the #28 keystone), the
  // groundwork for receiving a scraper over P2P and standing it up with no build-time
  // knowledge of it. Idempotent: re-applying the same sha is a safe verify, so this is
  // harmless alongside runMigrations (which still applies yad2 from the build glob; the
  // two converge on the same objects). Per-scraper failures are isolated.
  try {
    const en = await db.query(`SELECT id FROM scraper WHERE enabled = 1`);
    for (const row of en.rows) {
      try {
        const r = await instantiateScraper(db, row.id, log);
        log('scraper', `instantiated ${row.id}@${String(r.sha).slice(0, 8)}: ${r.applied.tables}T/${r.applied.indexes}I/${r.applied.views}V/${r.applied.config}C`);
      } catch (e) {
        log('scraper', `instantiate ${row.id} failed: ${e.message}`, 'error');
      }
    }
  } catch (e) { log('scraper', `enabled-scrapers instantiate failed: ${e.message}`, 'error'); }

  // Populate the snapshot-table registry from the now-instantiated apps' manifests (the
  // engine has no hardcoded table list). Enables snapshot dump/analyze/ingest/seed.
  try { const t = await refreshSnapshotTables(db); log('scraper', `snapshot tables from manifests: ${t.length ? t.join(', ') : '(none)'}`); }
  catch (e) { log('scraper', `refreshSnapshotTables failed: ${e.message}`, 'error'); }

  log('worker', 'ready');
  console.log('[sqlite-worker] fully initialized');
}

// FIREFOX DIAGNOSTIC BEACON (harness-only; inert in production).
// Headless Firefox routes extension console output NOWHERE — not to stdout, not to BiDi
// log.entryAdded. So a boot failure in this worker is INVISIBLE through every normal channel, which
// is what made "why won't the FF DB open?" so hard to see. `fetch()`, however, works fine from a
// worker. This beacon posts init progress to a local endpoint ONLY when self.__FF_DIAG is set
// (the harness injects it); in a shipped extension nothing sets it, so this is a dead no-op.
// Harness sets the diagnostic endpoint via a ?__ffdiag=<encoded-url> on the worker's own URL —
// available synchronously at module load, so it is set BEFORE init() runs (a postMessage would race
// the top-level init() call). Nothing appends this in production.
try {
  const q = new URLSearchParams(self.location && self.location.search || '');
  const d = q.get('__ffdiag');
  if (d) self.__FF_DIAG = decodeURIComponent(d);
} catch {}
function ffDiag(stage, extra) {
  try {
    const url = self.__FF_DIAG;
    if (!url) return;
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage, extra: extra ? String(extra).slice(0, 300) : null, at: Date.now() }) }).catch(() => {});
  } catch {}
}
ffDiag('init-call');
init().then(() => ffDiag('init-resolved')).catch((err) => {
  console.error('[sqlite-worker] FATAL init error:', err.message, err.stack);
  log('worker', `fatal init error: ${err.message}`, 'error');
  ffDiag('init-fatal', (err && (err.message + ' | ' + err.stack)) || err);
});
