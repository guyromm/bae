// WHAT A COLLECTING CONSUMER INSTALL STARTS WITH (#1202/7, 2026-12-23). A package for an outside user who collects a share of
// the work must not start on an app's own defaults (its config/*.sql: another install's pages). The zip's
// bootstrap.collectSetup = {<slug>: {rows: {<table without prefix>: [{col: value}]}, meta: {<key>: value}}} replaces them:
// stored once as _meta 'collect_setup:<slug>', applied once when the app is instantiated, never over what is there already.
// A setup with settings only (no rows) replaces nothing: it switches e.g. collecting on, and the app keeps its own starting
// list (#37/17/1: a package is configuration only, the app itself comes over the network).
// Only the app's own tables and keys (its table prefix) can be written: a zip is data, not a way into other apps or the engine.

const NAME = /^[a-z][a-z0-9_]{0,60}$/;
const scalar = (v) => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** The usable part of one app's setup, or null. */
export function cleanCollectSetup(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rows = {}, meta = {};
  for (const [t, list] of Object.entries(raw.rows || {})) {
    if (!NAME.test(t) || !Array.isArray(list)) continue;
    const ok = list.filter((r) => r && typeof r === 'object' && Object.keys(r).length && Object.entries(r).every(([c, v]) => NAME.test(c) && scalar(v))).slice(0, 1000);
    if (ok.length) rows[t] = ok;
  }
  for (const [k, v] of Object.entries(raw.meta || {})) if (k.length <= 500 && v !== null && scalar(v)) meta[k] = String(v);
  return Object.keys(rows).length || Object.keys(meta).length ? { rows, meta } : null;
}

/** Applies the stored setup of `slug` once. Returns true when it brings its own rows, or can't be read: the app's own seed config is then skipped. */
export async function applyCollectSetup(db, slug, prefix, log) {
  if (!slug || !prefix) return false;
  const read = async (k) => (await db.query(`SELECT value FROM _meta WHERE key = ?`, [k])).rows?.[0]?.value ?? null;
  const text = await read('collect_setup:' + slug);
  if (text == null) return false;
  let raw = null, setup = null; try { raw = JSON.parse(text); setup = cleanCollectSetup(raw); } catch {}
  const ownRows = !setup || Object.keys(raw.rows || {}).length > 0;
  if ((await read('collect_setup_applied:' + slug)) != null) return ownRows;
  let nRows = 0, nMeta = 0; const skipped = [];
  for (const [t, list] of Object.entries(setup?.rows || {})) {
    const have = new Set(((await db.query(`SELECT name FROM pragma_table_info(?)`, [prefix + t])).rows || []).map((r) => r.name));
    for (const row of list) {
      const cols = Object.keys(row);
      const missing = cols.filter((c) => !have.has(c));
      if (missing.length) { skipped.push(`${prefix + t}.${missing.join('/')}`); continue; }
      await db.query(`INSERT INTO "${prefix + t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`, cols.map((c) => row[c]));
      nRows++;
    }
  }
  for (const [k, v] of Object.entries(setup?.meta || {})) {
    if (!k.startsWith(prefix)) { skipped.push(`key ${k.slice(0, 60)}`); continue; }
    await db.query(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`, [k, v]);
    nMeta++;
  }
  await db.query(`INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`, ['collect_setup_applied:' + slug, new Date().toISOString()]);
  if (log) log('scraper', `${slug}: the package's own collection setup applied (${nRows} rows, ${nMeta} settings)${skipped.length ? `; not applied: ${[...new Set(skipped)].join(', ')}` : ''}`);
  return ownRows;
}
