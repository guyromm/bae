// APP DATA GUARD (#1158/1, 12-20). Apps run in one database, so without a guard any app's code can read any other app's
// tables. An app that declares `"private": true` in its manifest (personal finance: bank and card statements) gets:
//   - its tables (every object named with its table prefix, its own raw table `<prefix>r` included) readable and
//     writable only by itself, by apps the user approved, and by the engine (the user's own pages);
//   - its secret settings in `app_secret`, which no app's SQL can read (the owner's collector asks the engine for them);
//   - its captured traffic in `<prefix>r` instead of the shared `r` (capture-chrome.js), and never in P2P.
// Another app asks with `"access": { "reads": ["<slug>", ...] }`; the engine records a pending request in app_access and
// the user approves or denies it on the Apps page. Only a private app can be granted (its own tables stay out of P2P,
// so what it reads cannot be shared on).
//
// Enforcement is sqlite3_set_authorizer (sqlite-db.js): each statement is prepared on behalf of a principal (null =
// the engine, else an app slug), and appGuardCheck() below decides per table touched. The state here is a cache of
// app_private + app_access, reloaded by loadAppGuard() after any change.
import { findDecl } from '../worker/meta-keys.js';

const _state = { privateByPrefix: [], grants: new Set(), apps: [], objects: new Set() };   // apps: [{ slug, prefix }] (all installed)

// Engine tables no app principal may touch at all.
// dev_trust / app_trust (#1164): an app must not trust its own developers, nor rewrite who wrote it.
const ENGINE_ONLY = new Set(['app_secret', 'app_access', 'app_private', 'dev_trust', 'app_trust', 'app_commit_sig', 'github_signing_key', 'github_account']);
// Authorizer action codes whose table name is the SECOND argument (index and trigger DDL, ALTER TABLE).
const TABLE_IN_ARG1 = new Set([1, 3, 5, 7, 10, 12, 14, 16, 26]);
const SQLITE_CREATE_TEMP_TRIGGER = 5, SQLITE_CREATE_TRIGGER = 7, SQLITE_ATTACH = 24, SQLITE_DETACH = 25;

function longestPrefixOwner(list, name) {
  let best = null;
  for (const a of list) if (a.prefix && name.startsWith(a.prefix) && (!best || a.prefix.length > best.prefix.length)) best = a;
  return best ? best.slug : null;
}

export function privateOwnerOf(name) {
  return longestPrefixOwner(_state.privateByPrefix, String(name || '').toLowerCase());
}

// The installed app owning an object name (its table prefix), or null for an engine object.
export function appOwnerOf(name) { return longestPrefixOwner(_state.apps, String(name || '').toLowerCase()); }

// The raw table an app's view reads: a private app's own "<prefix>r", else the shared r. The snapshot ingest windows by
// that table's ids (its MAX(id)), since a private app's rows are numbered there, not in r.
export function rawTableOfView(view) {
  const owner = privateOwnerOf(view);
  const a = owner && _state.privateByPrefix.find((x) => x.slug === owner);
  return a && /^[a-z0-9_]+$/.test(a.prefix) ? `"${a.prefix}r"` : 'r';
}

export function appMayTouch(principal, table) { return mayTouch(principal, table); }

function mayTouch(principal, table) {
  const t = String(table).toLowerCase();
  if (ENGINE_ONLY.has(t)) return false;
  const owner = privateOwnerOf(t);
  return !owner || principal === owner || _state.grants.has(`${principal}>${owner}`);
}

// VIEWER (#1202/5, 12-23): a person let in over the web to look at ONE app's data. Principal 'viewer:<slug>', set only by the
// worker for a request the remote UI marked. Everything is refused except reading that app's own tables: no write, no DDL,
// no PRAGMA, no engine table (so no _meta, r or sqlite_master), no other app. Reads through a view need the tables under it
// too, so a view over r is refused. The view name (s3) is never a reason to allow: a subquery can carry any name.
const VIEWER = 'viewer:';
export const viewerPrincipal = (slug) => VIEWER + slug;
const SQLITE_READ = 20, SQLITE_SELECT = 21, SQLITE_FUNCTION = 31, SQLITE_RECURSIVE = 33;
const VIEWER_TABLE_FUNCTIONS = new Set(['json_each', 'json_tree']);
function viewerDenied(slug, code, s0, s1) {
  if (code === SQLITE_SELECT || code === SQLITE_RECURSIVE) return false;
  if (code === SQLITE_FUNCTION) return String(s1).toLowerCase() === 'load_extension';
  if (code !== SQLITE_READ) return true;
  const t = String(s0 || '').toLowerCase();
  if (VIEWER_TABLE_FUNCTIONS.has(t)) return false;
  // SQLite also asks, with an empty column, about a FROM item no column is read from, a WITH name included.
  if (!s1 && !_state.objects.has(t) && !/^(sqlite_|pragma_)/.test(t)) return false;
  return ENGINE_ONLY.has(t) || appOwnerOf(t) !== slug;
}

// The authorizer policy. Returns true to DENY. `caller` is never null here (the engine is not checked).
export function appGuardCheck(caller, code, s0, s1, _s2, s3) {
  if (String(caller).startsWith(VIEWER)) return viewerDenied(caller.slice(VIEWER.length), code, s0, s1);
  if (code === SQLITE_ATTACH || code === SQLITE_DETACH) return true;
  // A trigger runs later inside someone else's statement (capture, cleanup), under their identity: apps don't create them.
  if (code === SQLITE_CREATE_TRIGGER || code === SQLITE_CREATE_TEMP_TRIGGER) return true;
  const table = TABLE_IN_ARG1.has(code) ? s1 : s0;
  if (!table) return false;
  if (!mayTouch(caller, table)) return true;
  // Read through a view or trigger: its owning app must be allowed too.
  if (s3) {
    const viaApp = longestPrefixOwner(_state.apps, String(s3).toLowerCase());
    if (viaApp && !mayTouch(viaApp, table)) return true;
  }
  return false;
}

export function isPrivateApp(slug) { return _state.privateByPrefix.some((a) => a.slug === slug); }

export async function loadAppGuard(db) {
  const apps = (await db.query(`SELECT id AS slug, table_prefix AS prefix FROM scraper WHERE id <> 'engine'`)).rows || [];
  const priv = (await db.query(`SELECT app AS slug, prefix FROM app_private`)).rows || [];
  // Only a private app can hold a grant (see above); a stale grant to an app that is no longer private is inert.
  const g = (await db.query(`SELECT a.app, a.target FROM app_access a JOIN app_private p ON p.app = a.app WHERE a.status = 'approved'`)).rows || [];
  _state.objects = new Set(((await db.query(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)).rows || []).map((r) => String(r.name).toLowerCase()));
  _state.apps = apps.map((a) => ({ slug: a.slug, prefix: String(a.prefix || '').toLowerCase() }));
  _state.privateByPrefix = priv.map((a) => ({ slug: a.slug, prefix: String(a.prefix || '').toLowerCase() }));
  _state.grants = new Set(g.map((x) => `${x.app}>${x.target}`));
  return { private: priv.map((a) => a.slug), grants: [..._state.grants] };
}

// Mirror an app's manifest into the guard tables after it is (re)installed: its private flag and its access requests.
// A request already decided keeps its decision; a target the manifest no longer lists is dropped.
export async function syncAppGuard(db, slug, manifest) {
  const raw = manifest?.raw || manifest || {};
  const prefix = manifest?.tablePrefix || raw.tablePrefix || '';
  if (raw.private === true && prefix) {
    await db.query(`INSERT INTO app_private (app, prefix) VALUES ($1, $2) ON CONFLICT (app) DO UPDATE SET prefix = excluded.prefix`, [slug, prefix]);
  } else {
    await db.query(`DELETE FROM app_private WHERE app = $1`, [slug]);
  }
  // Secret settings the user enters (site logins: declared secret, not runtime state) live in app_secret, out of every
  // app's SQL reach. Move any still in _meta (set before the guard existed).
  for (const k of secretSettingKeys(raw)) {
    const n = (await db.query(`SELECT COUNT(*) AS n FROM _meta WHERE key = $1`, [k])).rows?.[0]?.n;
    if (!Number(n)) continue;
    await db.query(`INSERT INTO app_secret (app, key, value) SELECT $1, key, value FROM _meta WHERE key = $2 ON CONFLICT (app, key) DO NOTHING`, [slug, k]);
    await db.query(`DELETE FROM _meta WHERE key = $1 AND EXISTS (SELECT 1 FROM app_secret WHERE app = $2 AND key = $1)`, [k, slug]);
  }
  const reads = [...new Set((Array.isArray(raw.access?.reads) ? raw.access.reads : []).map(String).filter((t) => t && t !== slug))];
  for (const t of reads) {
    await db.query(`INSERT INTO app_access (app, target, status) VALUES ($1, $2, 'pending') ON CONFLICT (app, target) DO NOTHING`, [slug, t]);
  }
  const keep = reads.length ? reads : [''];
  await db.query(`DELETE FROM app_access WHERE app = $1 AND target NOT IN (${keep.map((_, i) => `$${i + 2}`).join(', ')})`, [slug, ...keep]);
  return loadAppGuard(db);
}

// The manifest's secret settings that live in app_secret: config.keys entries with secret: true that are not runtime
// state (an app's own captured session tokens stay in _meta, where its code keeps them).
// Is `key` one of the app's secret settings? Exact keys, or a declared pattern (e.g. "mizrahi_login:*": one login per
// account, as many as the user adds).
export function isSecretSetting(raw, key) {
  const keys = Array.isArray(raw?.config?.keys) ? raw.config.keys : [];
  const d = findDecl(String(key || ''), keys);
  return !!d && keys.includes(d) && d.secret === true && d.kind !== 'state';
}
export function secretSettingKeys(raw) {
  const keys = Array.isArray(raw?.config?.keys) ? raw.config.keys : [];
  return keys.filter((d) => d && d.secret === true && d.kind !== 'state' && typeof d.key === 'string').map((d) => d.key);
}

// A db handle whose statements all run on behalf of `slug` (an app's own SQL: its install, its snapshot views).
export function asApp(db, slug) {
  if (!slug) return db;
  return new Proxy(db, {
    get(t, k) {
      if (k === 'query') return (sql, params, label) => t.query(sql, params, label, { caller: slug });
      if (k === 'exec') return (sql, label) => t.exec(sql, label, { caller: slug });
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

// Move a private app's rows out of the shared `r` into its own `<prefix>r` (same ids), then delete them from `r`. Runs at
// every install, so a row that reached `r` before the app became private (or from an old service worker) is moved too.
// Bounded by the (app, id) index. Returns the number moved.
export async function adoptPrivateRawRows(db, slug, prefix) {
  const t = `${prefix}r`;
  const has = (await db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $1`, [t])).rows?.length;
  if (!has) return 0;
  const cols = ((await db.query(`SELECT name FROM pragma_table_info('r')`)).rows || []).map((c) => c.name);
  const tcols = new Set(((await db.query(`SELECT name FROM pragma_table_info('${t}')`)).rows || []).map((c) => c.name));
  const both = cols.filter((c) => tcols.has(c)).map((c) => `"${c}"`).join(', ');
  const n = Number((await db.query(`SELECT COUNT(*) AS n FROM r WHERE app = $1`, [slug])).rows?.[0]?.n) || 0;
  if (!n) return 0;
  await db.query('BEGIN');
  try {
    await db.query(`INSERT OR IGNORE INTO "${t}" (${both}) SELECT ${both} FROM r WHERE app = $1`, [slug]);
    await db.query(`DELETE FROM r_content_key WHERE id IN (SELECT id FROM r WHERE app = $1)`, [slug]);
    await db.query(`DELETE FROM r WHERE app = $1 AND id IN (SELECT id FROM "${t}")`, [slug]);
    // The app's snapshot cursors counted r's ids; from now on its ids are <prefix>r's. Drop them so the next pass
    // recomputes from the tables' own watermark (the moved rows keep their ids, so nothing is ingested twice).
    await db.query(`DELETE FROM _meta WHERE (key LIKE 'snap_ingest_cursor:' || $1 || '%' OR key LIKE 'snap_local_wm:' || $1 || '%')`, [prefix]);
    await db.query('COMMIT');
  } catch (e) { try { await db.query('ROLLBACK'); } catch {} throw e; }
  return n;
}
