<script>
  // FIRST STEPS OF A PACKAGE INSTALL (#37/16/1): a zip that brings its own apps needs about a minute to install them, and
  // Chrome's "Allow User Scripts" switch has to be turned on by hand. Until both are done this covers the page and says what
  // is happening, because a half-installed dashboard looks broken. Nothing is stored: every state is read from the engine.
  let { apps = [], ready = false, needScripts = true, scriptsOff = false, scriptsKnown = false, late = false, onOpenSetting = () => {}, onDone = () => {} } = $props();
  const count = $derived(apps.filter((a) => a.done).length);
  const installing = $derived(!ready || count < apps.length);
</script>

<div class="setup" role="status" aria-live="polite">
  <h1>{installing ? 'Setting up. Please wait.' : scriptsOff ? 'One step left' : 'Ready'}</h1>
  <p class="lead">
    {#if installing}This takes about a minute. Keep this page open.
    {:else if scriptsOff}The apps are installed, but they can't collect anything until you turn on one Chrome setting.
    {:else}Everything is on.{/if}
  </p>
  <ol>
    <li class:done={!installing} class:now={installing}>
      <span class="mark">{#if installing}<span class="spin" aria-hidden="true"></span>{:else}✓{/if}</span>
      <div>
        <strong>{!ready && !count ? 'Starting' : `Installing your apps: ${count} of ${apps.length} ready`}</strong>
        <ul>{#each apps as a (a.slug)}<li class:ok={a.done}>{a.done ? '✓' : '…'} {a.name}</li>{/each}</ul>
        {#if late && installing}<p class="late">This is taking longer than usual. Close Chrome completely, open it again and come back to this page. <button class="link" onclick={onDone}>Continue without the missing apps</button></p>{/if}
      </div>
    </li>
    {#if needScripts}
    <li class:done={scriptsKnown && !scriptsOff} class:now={!installing && scriptsOff} class:red={scriptsOff}>
      <span class="mark">{scriptsKnown && !scriptsOff ? '✓' : '2'}</span>
      <div>
        <strong>Turn on “Allow User Scripts”</strong>
        {#if scriptsOff}
          <p>Press the button, find <b>Allow User Scripts</b> on the page that opens, turn it on, and come back here.</p>
          <button class="big" onclick={onOpenSetting}>Open the setting</button>
        {/if}
      </div>
    </li>
    {/if}
  </ol>
  {#if !installing && !scriptsOff}<button class="big go" onclick={onDone}>Start</button>{/if}
</div>

<style>
  .setup { max-width: 640px; margin: 6vh auto; padding: 0 24px; color: #1c1c28; font: 17px/1.5 system-ui, sans-serif; }
  h1 { font-size: 30px; margin: 0 0 6px; }
  .lead { margin: 0 0 26px; font-size: 18px; color: #444; }
  ol { list-style: none; margin: 0 0 24px; padding: 0; display: grid; gap: 14px; }
  ol > li { display: flex; gap: 16px; padding: 16px 18px; border: 2px solid #d5d5dd; border-radius: 10px; background: #fff; color: #777; }
  ol > li.now { border-color: #1f3a5f; color: #1c1c28; }
  ol > li.done { border-color: #1b6e3c; color: #1c1c28; }
  ol > li.red { border-color: #b3261e; background: #fdecea; color: #1c1c28; }
  .mark { flex: none; width: 28px; font-size: 22px; font-weight: 700; line-height: 1.2; text-align: center; }
  li.done .mark { color: #1b6e3c; } li.red .mark { color: #b3261e; }
  ul { list-style: none; margin: 6px 0 0; padding: 0; } ul li { color: #777; } ul li.ok { color: #1b6e3c; }
  .late { margin: 10px 0 0; color: #b3261e; font-weight: 600; }
  .link { font: inherit; padding: 0; border: 0; background: none; color: #1f3a5f; text-decoration: underline; cursor: pointer; }
  .big { font: 600 18px system-ui, sans-serif; padding: 12px 26px; border: 0; border-radius: 8px; background: #b3261e; color: #fff; cursor: pointer; }
  .big.go { background: #1b6e3c; }
  .spin { display: inline-block; width: 20px; height: 20px; border: 3px solid #c7d0dc; border-top-color: #1f3a5f; border-radius: 50%; animation: turn 1s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spin { animation-duration: 4s; } }
</style>
