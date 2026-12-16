#!/usr/bin/env node
// dataflow-push.mjs — push this collector's hourly COLLECTED counts to dataflow (#1020/5, doc:dataflow-push).
//
// dataflow shows what every system collects, processes and publishes. This instance pushes aggregated counts only: per
// hour, how many items its own collectors captured (rows first stored here, P2P imports excluded), per platform and
// metric. dataflow never reads the DB and never gets single items.
//
// Counts are snapshot rows stored in that hour by this install's own capture (import_source NULL or 'local'), read from
// each table's seen_at index over a bounded window. A (stage, metric, hour) slice replaces the earlier push of that
// slice, so the last hours are re-sent every run and late rows land.
//
// Usage: node tools/dataflow-push.mjs [--hours 3] [--backfill-days N] [--dry-run]
//   .env (mode 600): DATAFLOW_API, DATAFLOW_CONSUMER (this host's login name), DATAFLOW_PUSH_SECRET (never printed).
//   Loop mode (the tmux worker): --loop (every hour at :07).
//   Metrics (doc §5): 'items' = posts / listings / tweets / products / deals / shows first stored in that hour (extra.kind
//   says which), 'seen' = every snapshot row (sighting) in that hour; reactions, comments and likers keep their own metric.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DIR = new URL('..', import.meta.url).pathname;
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(k);
const envText = readFileSync(DIR + '.env', 'utf8');
const envVal = (k) => (new RegExp(`^${k}=(.*)$`, 'm').exec(envText) || [])[1]?.trim() || '';
// Both from the environment or this repo's .env: the receiver's API base and this host's login name (<system>@<host>).
const API = process.env.DATAFLOW_API || envVal('DATAFLOW_API');
const CONSUMER = process.env.DATAFLOW_CONSUMER || envVal('DATAFLOW_CONSUMER');
if (!API || !CONSUMER) { console.error('dataflow-push: set DATAFLOW_API and DATAFLOW_CONSUMER in .env (doc:dataflow-push)'); process.exit(1); }
const log = (s) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${s}`);

// What this instance collects. idx = the table's seen_at index (bounded range scan); a table without one is bounded by a
// rowid window from its end instead (rows are appended in time order).
const SOURCES = [
  { table: 'fb_group_posts_snapshot', platform: 'facebook', metric: 'items', kind: 'posts', source_kind: 'group', idx: null },
  { table: 'fb_profile_timeline_posts_snapshot', platform: 'facebook', metric: 'items', kind: 'posts', source_kind: 'page', idx: 'fb_profile_timeline_posts_snapshot_seenat_idx' },
  { table: 'fb_reactions_snapshot', platform: 'facebook', metric: 'reactions', idx: 'fb_reactions_snapshot_seenat_idx' },
  { table: 'fb_comments_snapshot', platform: 'facebook', metric: 'comments', idx: 'fb_comments_snapshot_seenat_idx' },
  { table: 'fb_marketplace_listings_snapshot', platform: 'facebook', metric: 'items', kind: 'listings', source_kind: 'marketplace', idx: 'fb_marketplace_listings_snapshot_seen_at_idx' },
  { table: 'x_tweets_snapshot', platform: 'twitter', metric: 'items', kind: 'tweets', idx: 'x_tweets_snapshot_seen_idx' },
  { table: 'ig_profile_posts_snapshot', platform: 'instagram', metric: 'items', kind: 'posts', idx: 'ig_profile_posts_snapshot_seen_idx' },
  { table: 'ig_post_likers_snapshot', platform: 'instagram', metric: 'likers', idx: 'ig_post_likers_snapshot_seen_idx' },
  { table: 'ksp_products_snapshot', platform: 'web', metric: 'items', kind: 'products', source_kind: 'site', source_id: 'ksp', idx: null },
  // The other host's sources (#1020/6): yad2 listings per category, deal sites, venue show pages, shop catalogs. A table
  // absent on a host is skipped, so one list serves both instances.
  { table: 'ivory_products_snapshot', platform: 'web', metric: 'items', kind: 'products', source_kind: 'site', source_id: 'ivory', idx: null },
  { table: 'bug_products_snapshot', platform: 'web', metric: 'items', kind: 'products', source_kind: 'site', source_id: 'bug', idx: null },
  { table: 'yad2_market_computer_components_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'market-computer-components', idx: 'yad2_market_computer_components_results_all_snapshot_seen_at_idx' },
  { table: 'yad2_market_riding_tool_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'market-riding-tool', idx: 'yad2_market_riding_tool_results_all_snapshot_seen_at_idx' },
  { table: 'yad2_realestate_recommendations_listings_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'realestate-recommendations', idx: 'yad2_realestate_recommendations_listings_all_snapshot_seen_at_idx' },
  { table: 'yad2_realestate_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'realestate', idx: 'yad2_realestate_results_all_snapshot_seen_at_idx' },
  { table: 'yad2_vehicles_cars_items_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'vehicles-cars-items', idx: 'yad2_vehicles_cars_items_all_snapshot_seen_at_idx' },
  { table: 'yad2_vehicles_cars_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'vehicles-cars', idx: 'yad2_vehicles_cars_results_all_snapshot_seen_at_idx' },
  { table: 'yad2_vehicles_motorcycles_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'vehicles-motorcycles', idx: 'yad2_vehicles_motorcycles_results_all_snapshot_seen_at_idx' },
  { table: 'yad2_vehicles_scooters_results_all_snapshot', platform: 'yad2', metric: 'items', kind: 'listings', source_kind: 'category', source_id: 'vehicles-scooters', idx: 'yad2_vehicles_scooters_results_all_snapshot_seen_at_idx' },
  { table: 'daka90_deals_snapshot', platform: 'web', metric: 'items', kind: 'deals', source_kind: 'site', source_id: 'daka90', idx: null },
  { table: 'hulyo_deals_snapshot', platform: 'web', metric: 'items', kind: 'deals', source_kind: 'site', source_id: 'hulyo', idx: 'hulyo_deals_snapshot_seen_at_idx' },
  { table: 'lastminute_deals_snapshot', platform: 'web', metric: 'items', kind: 'deals', source_kind: 'site', source_id: 'lastminute', idx: 'lastminute_deals_snapshot_seen_at_idx' },
  { table: 'anumuseum_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'anumuseum', idx: null },
  { table: 'bar_giyora_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'bar-giyora', idx: null },
  { table: 'barby_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'barby', idx: null },
  { table: 'cameri_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'cameri', idx: null },
  { table: 'duplexclub_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'duplexclub', idx: null },
  { table: 'gagarin_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'gagarin', idx: null },
  { table: 'gesher_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'gesher', idx: null },
  { table: 'habima_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'habima', idx: null },
  { table: 'hameretz2_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'hameretz2', idx: null },
  { table: 'hatarbut_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'hatarbut', idx: null },
  { table: 'lessin_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'lessin', idx: null },
  { table: 'levontin7_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'levontin7', idx: null },
  { table: 'mishkan7_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'mishkan7', idx: null },
  { table: 'mishkan_ashdod_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'mishkan-ashdod', idx: null },
  { table: 'radical_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'radical', idx: null },
  { table: 'tamuseum_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'tamuseum', idx: null },
  { table: 'tmu_na_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'tmu-na', idx: null },
  { table: 'tzavta_shows_snapshot', platform: 'web', metric: 'items', kind: 'shows', source_kind: 'site', source_id: 'tzavta', idx: null },
];

function q(sql) {
  const out = execFileSync('timeout', ['120', process.execPath, DIR + 'tools/db.mjs', '--json', sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}
const iso = (d) => d.toISOString().slice(0, 13) + ':00:00Z';
const sqlTs = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

async function counts(from, to) {
  const rows = [];
  const hours = [];
  for (let t = new Date(from); t < to; t = new Date(t.getTime() + 3600e3)) hours.push(iso(t));
  for (const s of SOURCES) {
    let tableOk = false;
    try { tableOk = q(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='${s.table}'`).length > 0; } catch {}
    if (!tableOk) continue;
    let prov = false;
    try { prov = q(`SELECT 1 AS x FROM pragma_table_info('${s.table}') WHERE name='import_source'`).length > 0; } catch {}
    const local = prov ? ` AND COALESCE(import_source, 'local') = 'local'` : '';
    const range = `seen_at >= '${sqlTs(from)}' AND seen_at < '${sqlTs(to)}'`;
    // The seen_at index by what it indexes, not by name: names differ between hosts (a table rebuilt live carries
    // '__rb' index names on one host, 12-16). The listed idx is only a hint; no index on seen_at = rowid bound.
    let idx = null;
    try {
      const cand = q(`SELECT m.name AS name FROM sqlite_master m WHERE m.type='index' AND m.tbl_name='${s.table}'`).map((r) => r.name);
      for (const n of cand) {
        const first = q(`SELECT name FROM pragma_index_info('${n}') WHERE seqno = 0`)[0]?.name;
        if (first === 'seen_at') { idx = n; if (n === s.idx) break; }
      }
    } catch { idx = null; }
    const src = idx ? `${s.table} INDEXED BY ${idx}` : s.table;
    // No seen_at index: bound by rowid from the end (2M rows covers well over the default window on every table here).
    const bound = idx ? '' : ` AND rowid > (SELECT MAX(rowid) FROM ${s.table}) - 2000000`;
    let got = [];
    try {
      got = q(`SELECT strftime('%Y-%m-%dT%H:00:00Z', seen_at) AS b, COUNT(*) AS n FROM ${src} WHERE ${range}${bound}${local} GROUP BY b`);
    } catch (e) { log(`[${s.table}] skipped: ${String(e.message).slice(0, 120)}`); continue; }
    const by = new Map(got.map((r) => [r.b, Number(r.n) || 0]));
    const dims = { platform: s.platform, ...(s.source_kind ? { source_kind: s.source_kind } : {}), ...(s.source_id ? { source_id: s.source_id } : {}),
      extra: { table: s.table, ...(s.kind ? { kind: s.kind } : {}) } };
    if (s.metric !== 'items') {
      for (const h of hours) rows.push({ bucket: h, stage: 'collected', metric: s.metric, count: by.get(h) || 0, ...dims });
      continue;
    }
    // ITEMS = FIRST-SEEN ONLY, SIGHTINGS = 'seen' (doc:dataflow-push §5, dataflow #12089, 12-16): a snapshot row per
    // sighting made 'items' count every re-sighting (2.0M deal sightings vs ~18.5k new deals). 'seen' keeps that count;
    // 'items' counts the rows in the hour whose item key has no earlier row (any origin: an item P2P brought first is not
    // new here). The key = the columns of the table's unique index that ends in seen_at, so the 'earlier row' test is one
    // seek in that index; a table without such an index sends 'seen' only (logged), never a guessed 'items'.
    for (const h of hours) rows.push({ bucket: h, stage: 'collected', metric: 'seen', count: by.get(h) || 0, ...dims });
    let keyCols = null, keyIdx = null;
    try {
      for (const ix of q(`SELECT name, "unique" AS u FROM pragma_index_list('${s.table}')`)) {
        if (!Number(ix.u)) continue;
        const cols = q(`SELECT name FROM pragma_index_info('${ix.name}') ORDER BY seqno`).map((r) => r.name);
        if (cols.length >= 2 && cols[cols.length - 1] === 'seen_at' && cols.every(Boolean)) { keyCols = cols.slice(0, -1); keyIdx = ix.name; break; }
      }
    } catch {}
    if (!keyCols) { log(`[${s.table}] no unique (key..., seen_at) index: items not counted, seen only`); continue; }
    const same = keyCols.map((c) => `y."${c}" IS x."${c}"`).join(' AND ');
    let fresh = [];
    try {
      fresh = q(`SELECT strftime('%Y-%m-%dT%H:00:00Z', x.seen_at) AS b, COUNT(*) AS n FROM ${src.replace(s.table, `${s.table} AS x`).replace(/^(\S+) AS x INDEXED BY/, '$1 AS x INDEXED BY')} WHERE ${range.replace(/seen_at/g, 'x.seen_at')}${bound.replace('AND rowid', 'AND x.rowid')}${local.replace('import_source', 'x.import_source')}
        AND NOT EXISTS (SELECT 1 FROM ${s.table} AS y INDEXED BY ${keyIdx} WHERE ${same} AND y.seen_at < x.seen_at) GROUP BY b`);
    } catch (e) { log(`[${s.table}] items skipped: ${String(e.message).slice(0, 120)}`); continue; }
    const nb = new Map(fresh.map((r) => [r.b, Number(r.n) || 0]));
    for (const h of hours) rows.push({ bucket: h, stage: 'collected', metric: 'items', count: nb.get(h) || 0, ...dims });
  }
  return rows;
}

async function login() {
  const secret = envVal('DATAFLOW_PUSH_SECRET');
  if (!secret) throw new Error('DATAFLOW_PUSH_SECRET missing in .env');
  // Retried like the push: after minutes of counting, the first request can hit a connection the server already closed.
  let r = null;
  for (let a = 1; a <= 3; a++) {
    try { r = await fetch(API + '/rpc/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ consumer: CONSUMER, secret }) }); break; }
    catch (e) { if (a === 3) throw e; log(`login try ${a} failed (${String(e.cause?.message || e.message).slice(0, 80)}), retrying`); await new Promise((res) => setTimeout(res, 5000 * a)); }
  }
  if (!r.ok) throw new Error(`login ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).token;
}

async function push(rows) {
  // A slice is (stage, metric, hour): every row of one metric+hour must be in the same push. Split by whole days.
  const token = await login();
  const byDay = new Map();
  for (const r of rows) { const d = r.bucket.slice(0, 10); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(r); }
  let total = 0;
  for (const [day, part] of byDay) {
    // A dropped connection (12-16: 'other side closed' mid-backfill) is retried, 3 tries with a growing pause; a push
    // replaces its slices, so a repeat is harmless.
    let r = null;
    for (let a = 1; a <= 3; a++) {
      try { r = await fetch(API + '/rpc/push', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ rows: part }) }); break; }
      catch (e) { if (a === 3) throw e; log(`push ${day} try ${a} failed (${String(e.cause?.message || e.message).slice(0, 80)}), retrying`); await new Promise((res) => setTimeout(res, 5000 * a)); }
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`push ${day} ${r.status}: ${t.slice(0, 300)}`);
    const j = JSON.parse(t); total += Number(j.facts || 0);
    log(`pushed ${day}: ${j.rows} rows, ${j.facts} facts, push ${j.push_id}`);
  }
  return total;
}

async function runOnce() {
  const now = new Date();
  const to = new Date(Math.floor(now.getTime() / 3600e3) * 3600e3 + 3600e3);   // through the current (partial) hour
  const back = has('--backfill-days') ? Number(arg('--backfill-days', '1')) * 24 : Number(arg('--hours', '3'));
  const from = new Date(to.getTime() - back * 3600e3);
  // A backfill goes ONE DAY AT A TIME (12-16): the first-seen test seeks an index per row, and a week at once on the
  // big tables held the shared DB connection for ~15 s per query. Each day is counted and pushed before the next.
  if (has('--backfill-days') && !has('--dry-run')) {
    // --totals: also print this run's own sums per platform/metric (for comparing with dataflow's my_totals).
    const tot = new Map();
    for (let d = new Date(from); d < to; d = new Date(d.getTime() + 86400e3)) {
      const e = new Date(Math.min(d.getTime() + 86400e3, to.getTime()));
      const part = await counts(d, e);
      log(`${part.length} facts for ${iso(d)}..${iso(e)}`);
      await push(part);
      for (const r of part) { const k = `${r.platform} ${r.metric}`; tot.set(k, (tot.get(k) || 0) + r.count); }
    }
    if (has('--totals')) for (const [k, n] of [...tot].sort()) log(`total ${iso(from)}..${iso(to)} ${k} ${n}`);
    return;
  }
  const rows = await counts(from, to);
  // --zero-old-metrics (once, 12-16): the first backfill used metrics posts/listings/tweets/products; dataflow asked for
  // them as metric 'items' (doc §5). Zero rows for the old names over the same hours replace those slices with nothing.
  if (has('--zero-old-metrics')) {
    const hours = [...new Set(rows.map((r) => r.bucket))];
    for (const h of hours) for (const [metric, platform] of [['posts', 'facebook'], ['posts', 'instagram'], ['listings', 'facebook'], ['tweets', 'twitter'], ['products', 'web'], ['listings', 'yad2'], ['deals', 'web'], ['shows', 'web']])
      rows.push({ bucket: h, stage: 'collected', metric, count: 0, platform });
  }
  const sum = rows.reduce((a, r) => a + r.count, 0);
  log(`${rows.length} facts for ${iso(from)}..${iso(to)} (${sum} items)`);
  if (has('--dry-run')) { console.log(JSON.stringify(rows.filter((r) => r.count).slice(0, 12), null, 1)); return; }
  await push(rows);
}

if (has('--loop')) {
  // The tmux worker: one run at start, then every hour at :07 (late rows of the last hours are re-sent each time).
  for (;;) {
    try { await runOnce(); } catch (e) {
      const m = String(e.message).slice(0, 300); log(`ERROR ${m}`);
      // Escalate like every monitor (CLAUDE.md "Monitors and workers"): through notify-agent, once per failed hour.
      try { execFileSync('bash', [DIR + 'tools/notify-agent.sh', `DATAFLOW PUSH (#1020/5) failed: ${m.slice(0, 160)}`]); } catch {}
    }
    try { execFileSync('bash', ['-c', `echo "$(date -u +%FT%TZ)" > "${DIR}.monitor-heartbeats/dataflow-push"`]); } catch {}
    const n = new Date(); const next = new Date(n); next.setUTCMinutes(7, 0, 0); if (next <= n) next.setUTCHours(next.getUTCHours() + 1);
    await new Promise((r) => setTimeout(r, next - n));
  }
} else {
  await runOnce();
}
