<script>
  // FIRST STEPS OF A PACKAGE INSTALL (#37/16/1, #37/17/2): what is being fetched, how far it is, and what exactly is wrong when
  // something is. The rules and the words are in shared/setup-state.js; every number is the engine's. compact = the same
  // facts as a box on the Apps page, shown there while something is still arriving or broken.
  import { setupView, setupWords } from '../../shared/setup-state.js';
  let { raw, compact = false, onOpenSetting = () => {}, onDone = () => {} } = $props();
  let lang = $state(/^(he|iw)/i.test(navigator.language || '') ? 'he' : 'en');
  try { lang = localStorage.getItem('setup_lang') || lang; } catch { /* no storage: the browser's language */ }
  const setLang = (l) => { lang = l; try { localStorage.setItem('setup_lang', l); } catch { /* only for this page */ } };
  const L = $derived(setupWords(lang));
  const v = $derived(setupView(raw, lang));
  const scriptsOn = $derived(raw.scriptsKnown && !raw.scriptsOff);
  const appsIn = $derived(raw.ready && raw.apps.every((a) => a.done));
  const issues = $derived(v.problems.filter((p) => compact || p.id !== 'scripts'));   // the big screen has a step of its own for that switch
</script>

<div class="setup" class:compact dir={lang === 'he' ? 'rtl' : 'ltr'} lang={lang}>
  <div class="langs">
    <button class:on={lang === 'he'} onclick={() => setLang('he')} lang="he">עברית</button>
    <button class:on={lang === 'en'} onclick={() => setLang('en')} lang="en">English</button>
  </div>
  {#if compact}<h2>{v.title}</h2>{:else}<h1 role="status" aria-live="polite">{v.title}</h1><p class="lead">{v.lead}</p>{/if}

  {#each issues as p (p.id)}
    <div class="issue" class:soft={p.id === 'sender' || p.id === 'stall'} role="alert">
      <strong>{p.title}</strong>
      <p>{p.text}</p>
      {#if p.button}<button class="big" onclick={onOpenSetting}>{L.open}</button>{/if}
    </div>
  {/each}

  <ol>
    <li class:done={appsIn} class:now={!appsIn}>
      <span class="mark">{#if appsIn}✓{:else if v.state === 'work'}<span class="spin" aria-hidden="true"></span>{:else}1{/if}</span>
      <div>
        <strong>{v.count}</strong>
        <ul>{#each v.apps as a (a.slug)}<li class:ok={a.done}><span class="nm">{a.name}</span> <span>{a.text}</span></li>{/each}</ul>
      </div>
    </li>
    {#if raw.needScripts && !compact}
    <li class:done={scriptsOn} class:now={appsIn && raw.scriptsOff} class:red={raw.scriptsOff}>
      <span class="mark">{scriptsOn ? '✓' : '2'}</span>
      <div>
        <strong>{L.scripts}</strong>
        {#if raw.scriptsOff}<p>{L.scriptsHow}</p><button class="big" onclick={onOpenSetting}>{L.open}</button>{/if}
      </div>
    </li>
    {/if}
    {#if v.data}
    <li class:now={v.data.busy}>
      <span class="mark">{raw.needScripts && !compact ? '3' : '2'}</span>
      <div class="wide">
        <strong>{L.data}</strong>
        <p>{v.data.text}</p>
        {#if v.data.busy && v.data.pct != null}<progress max="100" value={v.data.pct} aria-label={L.data}></progress>{/if}
        {#if v.data.note}<p class="dim">{v.data.note}</p>{/if}
      </div>
    </li>
    {/if}
  </ol>
  {#if v.moved}<p class="dim">{v.moved}</p>{/if}
  {#if !compact}
    {#if v.state === 'ready'}<button class="big go" onclick={onDone}>{L.start}</button>
    {:else if raw.ready && raw.now - raw.openedAt > 4 * 60000}<button class="link" onclick={onDone}>{L.skip}</button>{/if}
  {/if}
</div>

<style>
  .setup { max-width: 640px; margin: 5vh auto; padding: 0 20px; color: #1c1c28; font: 17px/1.5 system-ui, sans-serif; text-align: start; }
  .compact { max-width: 760px; margin: 0 0 16px; padding: 14px 16px; border: 1px solid #c7d0dc; border-radius: 8px; background: #fff; font-size: 14px; }
  .langs { display: flex; gap: 12px; justify-content: flex-end; }
  .langs button { font: 14px system-ui, sans-serif; padding: 2px 0; border: 0; background: none; color: #1f3a5f; cursor: pointer; text-decoration: underline; }
  .langs button.on { color: #1c1c28; font-weight: 600; text-decoration: none; }
  h1 { font-size: 28px; line-height: 1.25; margin: 0 0 6px; } h2 { font-size: 17px; margin: 0 0 8px; }
  .lead { margin: 0 0 20px; font-size: 18px; color: #444; }
  .issue { margin: 0 0 14px; padding: 14px 18px; border-radius: 10px; background: #fdecea; border: 2px solid #b3261e; overflow-wrap: anywhere; }
  .issue.soft { background: #fff6e0; border-color: #b26a00; }
  p { margin: 4px 0 0; } .issue .big { margin-top: 10px; }
  ol { list-style: none; margin: 0 0 18px; padding: 0; display: grid; gap: 12px; }
  ol > li { display: flex; gap: 14px; padding: 14px 16px; border: 2px solid #d5d5dd; border-radius: 10px; background: #fff; }
  .compact ol > li { padding: 8px 12px; border-width: 1px; }
  ol > li.now { border-color: #1f3a5f; } ol > li.done { border-color: #1b6e3c; } ol > li.red { border-color: #b3261e; background: #fdecea; }
  ol > li > div { min-width: 0; flex: 1; }
  .mark { flex: none; width: 26px; font-size: 21px; font-weight: 700; line-height: 1.2; text-align: center; color: #555; }
  li.done .mark { color: #1b6e3c; } li.red .mark { color: #b3261e; }
  ul { list-style: none; margin: 6px 0 0; padding: 0; } ul li { color: #555; } ul li.ok { color: #1b6e3c; }
  ul li { display: flex; flex-wrap: wrap; gap: 0 10px; } .nm { font-weight: 600; min-width: 9em; }
  progress { width: 100%; height: 12px; margin-top: 8px; accent-color: #1f3a5f; }
  .dim { color: #555; font-size: 0.88em; }
  .link { font: inherit; padding: 0; border: 0; background: none; color: #1f3a5f; text-decoration: underline; cursor: pointer; }
  .big { font: 600 18px system-ui, sans-serif; padding: 12px 26px; border: 0; border-radius: 8px; background: #b3261e; color: #fff; cursor: pointer; margin-top: 8px; }
  .big.go { background: #1b6e3c; }
  .spin { display: inline-block; width: 20px; height: 20px; border: 3px solid #c7d0dc; border-top-color: #1f3a5f; border-radius: 50%; animation: turn 1s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spin { animation-duration: 4s; } }
</style>
