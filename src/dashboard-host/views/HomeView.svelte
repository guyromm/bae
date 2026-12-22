<script>
  // HOME (#1158/1, the maintainer 12-21): the screen the dashboard opens on. One place for what used to be split between
  // the engine Overview (per app: new today and yesterday, last capture, worker tabs, walls) and the Apps gallery (what
  // each app does, the sites it works on, who wrote it, what it shares over P2P). Installed = enabled apps, with their
  // numbers; Available = apps present but off and apps peers offer. With nothing installed, Available is the page.
  // Both lists filter by text and category; the filters live in the URL (hq, hcat). Installing, enabling and trust
  // decisions stay on the Apps page, which this links to.
  // Reads: scraper:overview (cheap index seeks, refreshed every 60 s) and scraper:gallery (cached per installed sha).
  import { onMount } from 'svelte';
  import { getHashParam, setHashParam } from '../lib/hashstate.js';
  let { onOpenApp = () => {}, onOpenApps = () => {} } = $props();

  const setParam = (k, v) => setHashParam(k, v || '');

  let ov = $state(null), gallery = $state(null), error = $state(''), tabs = $state([]), loadedAt = $state(null);
  let q = $state(getHashParam('hq')), cat = $state(getHashParam('hcat'));
  let showAvail = $state(getHashParam('havail') === '1');

  async function loadOverview() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:overview' });
      if (!res || res.error) throw new Error(res?.error || 'no answer');
      ov = res; error = '';
      try { tabs = (await chrome.tabs.query({})).map((t) => t.url || ''); } catch { tabs = []; }
      loadedAt = new Date();
    } catch (e) { error = e.message; }
  }
  // What each app runs again and again (collection rounds, its own actions, imports, exports, derived tables): the
  // Recurring screen's rows (scraper:recurring), grouped by app, for the Schedule column.
  let recurring = $state(null);
  async function loadRecurring() {
    try { const r = await chrome.runtime.sendMessage({ type: 'scraper:recurring' }); if (Array.isArray(r?.rows)) recurring = r.rows; } catch { /* keep the last */ }
  }
  const schedOf = $derived.by(() => { const m = new Map(); for (const r of recurring || []) { if (!m.has(r.app)) m.set(r.app, []); m.get(r.app).push(r); } return m; });
  const ts = (v) => { if (!v) return null; const t = typeof v === 'number' ? v : Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')); return Number.isFinite(t) ? t : null; };
  function inRel(v) {
    const t = ts(v); if (t == null) return '';
    const s = (t - Date.now()) / 1000, a = Math.abs(s);
    const w = a < 90 ? `${Math.round(a)} s` : a < 5400 ? `${Math.round(a / 60)} min` : a < 172800 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} d`;
    return s >= 0 ? `in ${w}` : `${w} overdue`;
  }
  async function loadGallery() {
    try { const r = await chrome.runtime.sendMessage({ type: 'scraper:gallery' }); if (Array.isArray(r?.apps)) gallery = r.apps; }
    catch (e) { if (!gallery) error = e.message; }
  }
  onMount(() => { loadOverview(); loadGallery(); loadRecurring(); const t = setInterval(() => { loadOverview(); loadRecurring(); }, 60000); return () => clearInterval(t); });

  const name = (g) => g.gallery?.name || g.name || g.slug;
  const category = (g) => g.gallery?.category || (g.offered ? 'Offered by peers' : 'Other');
  const tagline = (g) => g.gallery?.tagline || g.description || '';
  const stat = $derived(new Map((ov?.apps || []).map((a) => [a.slug, a])));
  const all = $derived(gallery || []);
  const installed = $derived(all.filter((g) => g.enabled));
  const available = $derived(all.filter((g) => !g.enabled));
  // With nothing installed the available apps are the page; otherwise they open on request, or whenever a search or a
  // category is on: a match must never sit behind "show".
  const filtering = $derived(!!q.trim() || !!cat);
  const availOpen = $derived(showAvail || filtering || (gallery != null && !installed.length));
  const categories = $derived([...new Set(all.map(category))].sort());
  const hay = (g) => [g.slug, name(g), tagline(g), g.gallery?.description || '', category(g), ...(g.domains || []),
    ...(g.developers || []).flatMap((d) => [d.label, d.github || '', ...(d.emails || [])])].join(' ').toLowerCase();
  const match = (g) => (!cat || category(g) === cat) && (!q.trim() || q.trim().toLowerCase().split(/\s+/).every((w) => hay(g).includes(w)));
  const byName = (a, b) => name(a).localeCompare(name(b));
  const instShown = $derived(installed.filter(match).sort(byName));
  const availShown = $derived(available.filter(match).sort((a, b) => (a.offered - b.offered) || byName(a, b)));

  function setQ(v) { q = v; setParam('hq', v.trim()); }
  function setCat(c) { cat = cat === c ? '' : c; setParam('hcat', cat); }
  function toggleAvail() { showAvail = !availOpen; setParam('havail', showAvail ? '1' : ''); }

  const workerTabs = (a) => a?.workerHash ? tabs.filter((u) => u.includes(`#${a.workerHash}=`) || u.includes(`&${a.workerHash}=`)).length : null;
  // Expected worker tabs: autocollect on × the app's worker count; 0 when autocollect is off; unknown without the key.
  const expectedTabs = (a) => a?.autocollect == null ? null : (a.autocollect ? (a.workerCount || 1) : 0);
  function ago(ts) {
    if (!ts) return '—';
    const t = Date.parse(String(ts).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? '' : 'Z'));
    if (!Number.isFinite(t)) return String(ts);
    const s = Math.max(0, (Date.now() - t) / 1000);
    return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
  }
  const n = (v) => v == null ? '?' : Number(v).toLocaleString();
  // What goes over P2P, as the engine computes it from the manifest (shared/p2p-policy.js): the same rule it seeds by.
  const p2p = (g) => !g.sharing ? (g.offered ? 'not known until installed' : '—')
    : g.sharing.private ? 'code only (private app)' : g.sharing.usesP2p ? `code + ${g.sharing.shared.length} table(s)` : 'code only';
  const p2pTitle = (g) => g.sharing?.usesP2p ? `Shared with your trusted peers: ${g.sharing.shared.join(', ')}` : 'The app\'s code is offered to other installs; the engine shares none of its data. This is the engine\'s P2P only: an app\'s own code can still reach the network.';
  const tile = (s) => `hsl(${[...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)} 45% 48%)`;
</script>

{#snippet who(g)}
  {#if g.developers?.length}
    {#each g.developers as d, i (d.id)}{i ? ', ' : ''}{#if d.verified}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener" title="Verified: {d.signed} of {d.commits} commit(s) signed with a key the GitHub account {d.github} publishes">{d.label} ✓</a>{:else}<span title="Unverified ({d.bad ? 'a signature that does not verify' : d.id.startsWith('key:') ? 'a key no known GitHub account publishes' : 'unsigned commits'}): {d.commits} commit(s)">{d.label}</span>{/if}{#if !d.trusted}{' '}<a class="untr" href="#/?scope=engine&tab=trust" title="Not trusted for this app: its P2P updates wait for you. Change it on the Trust screen.">(not trusted)</a>{/if}{/each}
  {:else if g.offered}<span class="hint" title={g.cardFrom && !g.cardTrusted ? 'This text and logo are the claim of a peer you have not trusted' : ''}>offered by {g.peers || '?'} peer(s){g.cardFrom ? `, described by ${g.cardFrom}${g.cardTrusted ? '' : ' (not trusted)'}` : ''}</span>{:else}<span class="hint">—</span>{/if}
{/snippet}
{#snippet appCell(g, open)}
  <div class="app">
    {#if g.icon}<img class="icon" src={g.icon} alt="" />{:else}<span class="icon tile" style="background:{tile(g.slug)}">{name(g).slice(0, 1)}</span>{/if}
    <div>
      {#if open}<button class="link name" onclick={() => onOpenApp(g.slug)}>{name(g)}</button>{:else}<b class="name">{name(g)}</b>{/if}
      <div class="tag" title={g.gallery?.description || ''}>{tagline(g)}</div>
      {#if g.domains?.length}<div class="doms">{#each g.domains as d (d)}<span class="dom">{d}</span>{/each}</div>{/if}
    </div>
  </div>
{/snippet}

<div class="wrap">
  <header>
    <h2>Home</h2>
    {#if ov}<span class="engine">engine {String(ov.build || '').slice(0, 7) || '?'}{#if ov.migrationBlocked} · <b class="bad">migration blocked</b>{/if}</span>{/if}
    <button class="btn" onclick={() => { loadOverview(); loadGallery(); loadRecurring(); }}>Refresh</button>
    {#if loadedAt}<span class="hint">as of {loadedAt.toISOString().slice(11, 19)} UTC</span>{/if}
    <span class="sp"></span>
    <button class="btn" onclick={onOpenApps}>Manage apps</button>
  </header>
  {#if error}<p class="err">{error}</p>{/if}

  <div class="filters">
    <input type="search" placeholder="Search apps: name, site, developer, what it does" value={q} oninput={(e) => setQ(e.currentTarget.value)} />
    <button class:on={!cat} onclick={() => setCat('')}>All</button>
    {#each categories as c (c)}<button class:on={cat === c} onclick={() => setCat(c)}>{c}</button>{/each}
  </div>

  {#if gallery == null}<p class="hint">Loading the apps…</p>{:else}
    {#if installed.length}
      <h3>Installed <span class="sub">{instShown.length === installed.length ? installed.length : `${instShown.length} of ${installed.length}`}</span></h3>
      {#if instShown.length}
        <table>
          <thead><tr><th>App</th><th>New today (UTC)</th><th>New yesterday</th><th>Last capture</th><th>Worker tabs</th><th>Walls</th><th title="What the app runs again and again, how often, and when next (the app's Recurring screen)">Schedule</th><th>Developers</th><th>P2P</th></tr></thead>
          <tbody>
            {#each instShown as g (g.slug)}
              {@const a = stat.get(g.slug)}
              {@const exp = expectedTabs(a)}
              {@const open = workerTabs(a)}
              <tr>
                <td>{@render appCell(g, true)}</td>
                <td>{#if !a}<span class="hint">{ov ? '—' : '…'}</span>{:else if a.yield.length}{#each a.yield as y}<div title={y.error || `${y.ms} ms`} class:slow={y.ms > 200} class:bad={y.error}>{n(y.today)} <span class="lbl">{y.label}</span></div>{/each}{:else}<span class="hint">not declared</span>{/if}</td>
                <td>{#if a}{#each a.yield as y}<div class:slow={y.ms > 200}>{n(y.yesterday)} <span class="lbl">{y.label}</span></div>{/each}{/if}</td>
                <td title={a?.lastCapture || ''}>{a ? ago(a.lastCapture) : ''}</td>
                <td class:bad={exp != null && open != null && open < exp}>{#if a}{open == null ? '—' : open}{#if exp != null} / {exp}{/if}{#if a.autocollect === false} <span class="hint">(autocollect off)</span>{/if}{/if}</td>
                <td class:bad={!!a?.wall}>{#if a?.wall}{a.wall.kind || 'wall'}{#if a.wall.at} since {ago(a.wall.at)}{/if}{:else}—{/if}</td>
                <td class="sched">
                  {#if recurring == null}<span class="hint">…</span>
                  {:else if !(schedOf.get(g.slug) || []).length}<span class="hint">nothing recurring</span>
                  {:else}{#each schedOf.get(g.slug) as r, i (i)}<div class:off={r.status === 'off'} title={[r.status, r.note].filter(Boolean).join(' · ')}>{r.action}{#if r.every} <b>every {r.every}</b>{/if}{#if r.status === 'off'} <span class="hint">(off)</span>{:else if r.next_at} <span class="hint" class:bad={(ts(r.next_at) ?? Infinity) < Date.now() - 5 * 60000}>· next {inRel(r.next_at)}</span>{/if}</div>{/each}{/if}
                </td>
                <td class="devs">{@render who(g)}</td>
                <td title={p2pTitle(g)}>{p2p(g)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <p class="hint">New = the app's own yield counters (manifest overview.yield). Last capture is liveness: it moves on re-sightings too. Greyed = its read took over 200 ms. P2P is worked out by the engine from the app's manifest, by the same rule it shares data by.</p>
      {:else}<p class="hint">No installed app matches.</p>{/if}
    {/if}

    <h3>
      Available <span class="sub">{availShown.length === available.length ? available.length : `${availShown.length} of ${available.length}`}: present but off, or offered by peers</span>
      {#if installed.length && !filtering}<button class="link small" onclick={toggleAvail}>{availOpen ? 'hide' : 'show'}</button>{/if}
    </h3>
    {#if availOpen}
      {#if !available.length}<p class="hint">No other apps yet. Peers' apps appear here once a peer offers them.</p>
      {:else if !availShown.length}<p class="hint">No available app matches.</p>
      {:else}
        <table>
          <thead><tr><th>App</th><th>Developers</th><th>P2P</th><th>State</th></tr></thead>
          <tbody>
            {#each availShown as g (g.slug)}
              <tr class:offered={g.offered}>
                <td>{@render appCell(g, false)}</td>
                <td class="devs">{@render who(g)}</td>
                <td title={g.sharing ? p2pTitle(g) : ''}>{p2p(g)}</td>
                <td>{g.offered ? 'offered by peers' : g.userDisabled ? 'switched off' : 'installed, off'} · <button class="link" onclick={onOpenApps}>{g.offered ? 'install' : 'enable'} in Apps</button></td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .wrap { padding: 12px 16px; }
  header { display: flex; align-items: center; gap: 12px; }
  h2 { margin: 0; font-size: 18px; }
  h3 { font-size: 15px; margin: 18px 0 6px; display: flex; align-items: baseline; gap: 8px; }
  .sub { font-weight: normal; color: #666; font-size: 12px; }
  .sp { flex: 1; }
  .engine { color: #555; font-size: 13px; }
  .btn { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 12px; }
  .filters input { min-width: 320px; padding: 4px 8px; border: 1px solid #ccc; border-radius: 4px; font-size: 13px; }
  .filters button { border: 1px solid #dadce0; background: #fff; border-radius: 14px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
  .filters button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e5e5e5; font-size: 13px; vertical-align: top; }
  th { font-weight: 600; color: #444; }
  tr.offered td { background: #fafafa; }
  .app { display: flex; gap: 8px; min-width: 240px; max-width: 380px; }
  .icon { width: 32px; height: 32px; border-radius: 8px; object-fit: contain; flex: none; }
  .tile { display: inline-flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; }
  .name { font-weight: 600; }
  .tag { font-size: 12px; color: #555; }
  .doms { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 3px; }
  .dom { font-size: 11px; color: #3c4043; background: #f1f3f4; border-radius: 10px; padding: 0 6px; }
  .devs { font-size: 12px; max-width: 220px; }
  .sched { font-size: 12px; max-width: 300px; }
  .sched .off { opacity: 0.5; }
  .devs a { color: #0645ad; }
  .untr { color: #a60; }
  .lbl { color: #777; font-size: 12px; }
  .hint { color: #888; font-size: 12px; }
  .err, .bad { color: #c62828; }
  .slow { opacity: 0.55; }
  .link { background: none; border: 0; color: #1a73e8; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; text-align: left; }
  .small { font-size: 12px; font-weight: normal; }
</style>
