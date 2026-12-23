<script>
  // TRUST (#1220, the maintainer 12-22: "where do i see the engine's committers and whether they're trusted, and where do i
  // configure whom i trust? this should be class A"). One screen: who committed to the engine and to each app, whether that
  // is verified, whom the user trusts and for what (changed here), and peers that lost code trust. Worker messages
  // scraper:trust-overview (read), scraper:dev-trust-set and scraper:code-distrust (write). scope = 'engine' (everything)
  // or one app's slug (its committers only).
  import { onMount } from 'svelte';
  let { scope = 'engine' } = $props();
  let data = $state(null), err = $state(''), busy = $state(''), confirmAll = $state('');

  const send = async (m) => { const r = await chrome.runtime.sendMessage(m); if (!r || r.error) throw new Error(r?.error || 'no answer'); return r; };
  async function load() { try { data = await send({ type: 'scraper:trust-overview' }); err = ''; } catch (e) { err = e.message; } }
  onMount(load);

  async function set(dev, slug, s) {
    busy = `${dev}|${slug}`; confirmAll = '';
    try { await send({ type: 'scraper:dev-trust-set', slug, answers: [{ dev, scope: s }], decided: false }); await load(); } catch (e) { err = e.message; } finally { busy = ''; }
  }
  async function restore(id) {
    busy = id;
    try { await send({ type: 'scraper:code-distrust', peer: id, entry: null }); await load(); } catch (e) { err = e.message; } finally { busy = ''; }
  }
  const apps = $derived((data?.apps || []).filter((a) => scope === 'engine' ? a.slug !== 'engine' : a.slug === scope));
  const engine = $derived(scope === 'engine' ? (data?.apps || []).find((a) => a.slug === 'engine') : null);
  const bad = (a) => (a.developers || []).filter((d) => !d.trusted).length;
  const sorted = $derived([...apps].sort((a, b) => (bad(b) > 0) - (bad(a) > 0) || a.slug.localeCompare(b.slug)));
  // Everyone: one row per developer id, from the grants and the committers.
  const people = $derived.by(() => {
    const m = new Map();
    const at = (id) => { if (!m.has(id)) m.set(id, { id, label: id.replace(/^(gh|key|email):/, ''), verified: false, all: false, for: [], in: 0 }); return m.get(id); };
    for (const a of data?.apps || []) for (const d of a.developers || []) { const p = at(d.id); p.in++; p.label = d.label; p.verified = d.verified; p.github = d.github; p.emails = d.emails; }
    for (const g of data?.grants || []) { const p = at(g.dev); if (g.app === '*') p.all = true; else p.for.push(g.app); if (g.dev.startsWith('gh:')) { p.verified = true; p.github = g.dev.slice(3); } }
    return [...m.values()].sort((a, b) => b.verified - a.verified || b.in - a.in);
  });
  const peers = $derived(Object.entries(data?.peers || {}));
  const kind = (d) => d.verified ? 'verified GitHub account' : d.id.startsWith('key:') ? 'signed with a key no known GitHub account publishes' : d.bad ? 'a signature that does not verify' : 'unsigned: the name proves nothing';
  const day = (t) => t ? new Date(t * 1000).toISOString().slice(0, 10) : '';
</script>

{#snippet person(d)}
  {#if d.github}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener">{d.label}</a>{:else}<b>{d.label}</b>{/if}
  {#if d.emails?.length}<div class="sub">{d.emails.join(', ')}</div>{/if}
{/snippet}
{#snippet committers(a)}
  <table>
    <thead><tr><th>Committer</th><th>Identity</th><th>Commits</th><th>Last</th><th>Trusted</th><th></th></tr></thead>
    <tbody>
      {#each a.developers as d (d.id)}
        <tr class:no={!d.trusted}>
          <td>{@render person(d)}</td>
          <td class:warn={!d.verified}>{kind(d)}</td>
          <td>{d.commits}{#if d.signed < d.commits}<div class="sub">{d.commits - d.signed} unsigned</div>{/if}</td>
          <td>{day(d.last)}</td>
          <td>{#if d.trusted}<span class="ok">yes{d.trustedAll ? ', for everything' : ''}</span>{:else}<b class="warn">no</b>{/if}</td>
          <td>{#if d.trustedAll}<span class="sub">change under People</span>{:else if d.trusted}<button disabled={!!busy} onclick={() => set(d.id, a.slug, 'none')}>Stop trusting</button>
            {:else if d.id.startsWith('email:')}<span class="sub">can't be trusted: only a signature shows who it was</span>
            {:else}<button disabled={!!busy} onclick={() => set(d.id, a.slug, 'app')}>Trust for {a.slug === 'engine' ? 'the engine' : a.slug}</button>{/if}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

<div class="wrap">
  <header><h2>Trust{scope === 'engine' ? '' : ` (${scope})`}</h2><button onclick={load}>Refresh</button>
    {#if !data && !err}<span class="sub">Loading…</span>{/if}</header>
  <p class="hint">An update installs by itself only when every committer in it is trusted here. New commits must always be signed; an unsigned one is refused whoever it names.</p>
  {#if err}<p class="err">{err}</p>{/if}

  {#if data}
    {#if peers.length}
      <h3 class="warn">Installs whose code is not trusted</h3>
      <table><thead><tr><th>Install</th><th>Why</th><th>Since</th><th></th></tr></thead><tbody>
        {#each peers as [id, p] (id)}<tr class="no"><td><b>{p.label}</b></td><td>offered {p.slug} with {p.why}</td><td>{String(p.at || '').slice(0, 16).replace('T', ' ')}</td>
          <td><button disabled={!!busy} onclick={() => restore(id)}>Trust its code again</button></td></tr>{/each}
      </tbody></table>
      <p class="hint">No app or engine updates are taken from these installs. Their data still syncs.</p>
    {/if}

    {#if engine}
      <h3>Engine <span class="sub">{String(engine.head || '').slice(0, 7)}{#if data.signers?.length} · keys that may sign it: {data.signers.join(', ')}{/if}</span></h3>
      {#if engine.error}<p class="err">{engine.error}</p>{:else}{@render committers(engine)}{/if}

      <h3>People <span class="sub">whom you trust, and for what</span></h3>
      <table><thead><tr><th>Who</th><th>Identity</th><th>Committed to</th><th>Trusted for</th><th></th></tr></thead><tbody>
        {#each people as p (p.id)}
          <tr>
            <td>{@render person(p)}</td>
            <td class:warn={!p.verified}>{kind(p)}</td>
            <td>{p.in ? `${p.in} repo(s)` : 'nothing installed now'}</td>
            <td>{#if p.all}<b class="ok">everything</b>{:else if p.for.length}<details><summary>{p.for.length} of them</summary>
              {#each p.for as s (s)}<span class="chip">{s} <button class="x" title={`Stop trusting for ${s}`} disabled={!!busy} onclick={() => set(p.id, s, 'none')}>×</button></span>{/each}</details>{:else}<span class="warn">nothing</span>{/if}</td>
            <td>{#if p.all}<button disabled={!!busy} onclick={() => set(p.id, 'engine', 'none-all')}>Stop trusting for everything</button>
              {:else if p.verified}{#if confirmAll === p.id}<span class="sub">Their updates to any app and the engine will install without asking.</span> <button disabled={!!busy} onclick={() => set(p.id, 'engine', 'everything')}>Yes, trust for everything</button> <button onclick={() => (confirmAll = '')}>Cancel</button>
                {:else}<button disabled={!!busy} onclick={() => (confirmAll = p.id)}>Trust for everything…</button>{/if}{/if}</td>
          </tr>
        {/each}
      </tbody></table>
    {/if}

    {#if scope === 'engine'}<h3>Apps <span class="sub">{sorted.filter(bad).length ? `${sorted.filter(bad).length} with a committer you don't trust, first` : 'every committer is trusted'}</span></h3>{/if}
    {#each sorted as a (a.slug)}
      {#if scope === 'engine'}
        <details open={bad(a) > 0}><summary><b>{a.name}</b> <span class:warn={bad(a) > 0} class="sub">{a.error ? a.error : bad(a) ? `${bad(a)} not trusted` : `${a.developers.map((d) => d.label).join(', ') || 'no committers read'}`}</span></summary>
          {@render committers(a)}</details>
      {:else}{@render committers(a)}{/if}
    {/each}
  {/if}
</div>

<style>
  .wrap { padding: 12px 16px; max-width: 1200px; }
  header { display: flex; gap: 10px; align-items: center; }
  h2 { margin: 0; font-size: 18px; }
  h3 { margin: 22px 0 4px; font-size: 15px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #eee; font-size: 13px; vertical-align: top; }
  th { color: #555; font-weight: 600; font-size: 12px; }
  tr.no td { background: #fff8ec; }
  .sub, .hint { color: #777; font-size: 12px; font-weight: normal; }
  .ok { color: #2e7d32; }
  .warn { color: #a65c00; }
  .err { color: #c62828; }
  .chip { display: inline-block; background: #f1f3f4; border-radius: 10px; padding: 1px 8px; margin: 2px 4px 2px 0; font-size: 12px; }
  .x { border: 0; background: none; padding: 0 2px; }
  button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 3px 10px; cursor: pointer; font-size: 12px; }
  summary { cursor: pointer; padding: 4px 0; font-size: 13px; }
</style>
