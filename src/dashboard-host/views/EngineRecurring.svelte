<script>
  // RECURRING ACTIONS (#1164/2, the maintainer 12-20: "an engine-wide screen for all apps, and one for each app showing only
  // that app's recurring actions"). One list of everything that runs again and again: each app's collection rounds, its
  // own declared actions (manifest.recurring), derived tables, compute jobs, imports and exports, and the engine's own
  // jobs (the snapshot run and the service worker's alarms). Worker message scraper:recurring builds the rows from the
  // state each job already keeps; this page only renders, filters and sorts. scope = 'engine' (every app, plus the
  // engine) or one app's slug (that app only). Filters in the URL (rapp, rkind, rq).
  import { onMount } from 'svelte';
  import { readViewKey, writeViewKey } from '../lib/view-state.js';
  let { scope = 'engine', onOpenApp = () => {} } = $props();

  // What each service-worker alarm does (alarm name -> words). Alarms not named here show their own name.
  const ALARMS = {
    'snapshot': 'snapshot run (captured traffic -> app tables, then derived tables)',
    'compute': 'compute jobs and parsers (each app\'s background work)',
    'sync-push': 'export new rows to the configured APIs',
    'priority-lists': 'refresh the apps\' external priority lists',
    'import-lists': 'refresh the imported lists',
    'queue-remotes': 'pull work items from remote queues',
    'cleanup-r': 'retire captured traffic already turned into rows',
    'r-backup': 'back up captured traffic (incremental)',
    'ensure-worker-tabs': 'open the collectors\' worker tabs that should be open',
    'throttle-refresh': 'refresh the collectors\' rate-limit state',
    'register-collectors': 'keep the collectors registered in Chrome',
    'ensure-offscreen': 'keep the database document alive',
    'sweep-opened-tabs': 'close tabs the engine opened that are done',
    'dev-reload': 'developer install: pick up a new build',
  };
  const KIND_LABEL = { collection: 'Collection', app: 'App action', derived: 'Derived table', compute: 'Compute', import: 'Import', export: 'Export', engine: 'Engine', alarm: 'Engine timer' };
  const KIND_ORDER = ['collection', 'app', 'import', 'export', 'compute', 'derived', 'engine', 'alarm'];

  let data = $state(null), alarms = $state([]), err = $state(''), loading = $state(false), loadedAt = $state(null);
  const hp = () => new URLSearchParams((location.hash || '').replace(/^#\/?\??/, ''));
  let fApp = $state(hp().get('rapp') || '');
  let fKind = $state(readViewKey('rkind', KIND_ORDER, ''));
  let fq = $state(hp().get('rq') || '');

  async function load() {
    loading = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:recurring', ...(scope === 'engine' ? {} : { app: scope }) });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      data = res; err = ''; loadedAt = new Date();
      if (scope === 'engine') {
        try {
          alarms = (await chrome.alarms.getAll()).filter((a) => a.periodInMinutes && !/^close-tab-/.test(a.name))
            .map((a) => ({ app: 'engine', kind: 'alarm', action: ALARMS[a.name] || a.name, every: `${a.periodInMinutes} min`,
                           next_at: new Date(a.scheduledTime).toISOString(), note: `alarm ${a.name}` }));
        } catch { alarms = []; }
      }
    } catch (e) { err = e.message; } finally { loading = false; }
  }
  onMount(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); });

  const ts = (v) => { if (v == null || v === '') return null; const t = Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')); return Number.isFinite(t) ? t : null; };
  function rel(v) {
    const t = ts(v); if (t == null) return v == null ? '' : String(v);
    const s = (t - Date.now()) / 1000, a = Math.abs(s);
    const txt = a < 90 ? `${Math.round(a)} s` : a < 5400 ? `${Math.round(a / 60)} min` : a < 172800 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} d`;
    return s < 0 ? `${txt} ago` : `in ${txt}`;
  }
  const all = $derived([...(data?.rows || []), ...alarms]);
  const apps = $derived([...new Set(all.map((r) => r.app))].sort((a, b) => (a === 'engine') - (b === 'engine') || a.localeCompare(b)));
  const visible = (r) => (!fApp || r.app === fApp) && (!fKind || r.kind === fKind)
    && (!fq || `${r.action} ${r.note || ''} ${r.status || ''}`.toLowerCase().includes(fq.toLowerCase()));
  const groups = $derived(apps.map((app) => ({ app, rows: all.filter((r) => r.app === app && visible(r))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || String(a.action).localeCompare(String(b.action))) }))
    .filter((g) => g.rows.length));
  const bad = (r) => ['error', 'walled'].includes(String(r.status || ''));

  function setApp(v) { fApp = v; writeViewKey('rapp', v || null); }
  function setKind(v) { fKind = v; writeViewKey('rkind', v || null); }
  function setQ(v) { fq = v; writeViewKey('rq', v || null); }
</script>

<div class="wrap">
  <header>
    <h2>Recurring actions{scope === 'engine' ? ' (all apps and the engine)' : ` (${scope})`}</h2>
    {#if scope === 'engine' && data}
      <select value={fApp} onchange={(e) => setApp(e.currentTarget.value)}>
        <option value="">all apps</option>
        {#each apps as a (a)}<option value={a}>{a}</option>{/each}
      </select>
    {/if}
    <select value={fKind} onchange={(e) => setKind(e.currentTarget.value)}>
      <option value="">every kind</option>
      {#each KIND_ORDER as k (k)}{#if scope === 'engine' || !['engine', 'alarm'].includes(k)}<option value={k}>{KIND_LABEL[k]}</option>{/if}{/each}
    </select>
    <input placeholder="filter" value={fq} oninput={(e) => setQ(e.currentTarget.value)} />
    <button onclick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
    {#if loadedAt}<span class="hint">as of {loadedAt.toISOString().slice(11, 19)} UTC</span>{/if}
  </header>
  {#if err}<p class="err">{err}</p>{/if}
  {#if data && !groups.length}<p class="hint">Nothing recurring {fApp || fKind || fq ? 'matches the filter' : 'here'}.</p>{/if}
  {#each groups as g (g.app)}
    {#if scope === 'engine'}
      <h3>{#if g.app === 'engine'}engine{:else}<button class="link" onclick={() => onOpenApp(g.app)}>{g.app}</button>{/if}
        {#if g.rows.some(bad)}<span class="err small">{g.rows.filter(bad).length} need attention</span>{/if}</h3>
    {/if}
    <table>
      <thead><tr><th>Kind</th><th>Action</th><th>Every</th><th>Last run</th><th>Next</th><th>Status</th><th title="new items on the last run, when the job reports them">New</th><th>Note</th></tr></thead>
      <tbody>
        {#each g.rows as r, i (i)}
          <tr class:bad={bad(r)} class:off={r.status === 'off'}>
            <td>{KIND_LABEL[r.kind] || r.kind}</td>
            <td>{r.action}</td>
            <td>{r.every ?? ''}</td>
            <td title={r.last_run || ''}>{rel(r.last_run)}</td>
            <td title={r.next_at || ''} class:overdue={ts(r.next_at) != null && ts(r.next_at) < Date.now() - 5 * 60000}>{rel(r.next_at)}</td>
            <td>{r.status ?? ''}</td>
            <td>{r.new_items ?? ''}</td>
            <td class="note">{r.note ?? ''}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/each}
  {#if scope !== 'engine'}
    <p class="hint">An app can list more of its own recurring actions in its manifest (<code>recurring: [{'{'} label, sql {'}'}]</code>, one row per action with
      action, every, last_run, next_at, status, new_items, note).</p>
  {/if}
</div>

<style>
  .wrap { padding: 12px 16px; }
  header { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
  h2 { margin: 0; font-size: 18px; }
  h3 { margin: 18px 0 4px; font-size: 15px; }
  table { border-collapse: collapse; width: 100%; max-width: 1400px; }
  th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid #eee; font-size: 12px; vertical-align: top; }
  th { color: #555; font-weight: 600; }
  tr.bad td { background: #fff4f4; }
  tr.off td { color: #999; }
  td.overdue { color: #b26a00; }
  td.note { color: #555; max-width: 420px; }
  .hint { color: #888; font-size: 12px; font-weight: normal; }
  .err { color: #c62828; }
  .small { font-size: 12px; font-weight: normal; margin-left: 8px; }
  button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  .link { border: 0; padding: 0; color: #1a73e8; text-decoration: underline; font-size: 15px; background: none; }
  input, select { font-size: 12px; padding: 3px 6px; }
</style>
