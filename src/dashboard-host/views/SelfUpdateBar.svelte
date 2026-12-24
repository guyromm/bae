<script>
  // LET BAE UPDATE ITSELF (#37/18). Two clicks in the life of an install: pick Bae's own folder, and after the next Chrome
  // start "Allow on every visit". Until then this line stays on every screen; afterwards it shows only a waiting update.
  // Only on an install made from a zip (bootstrap.json), in the extension itself: over the web dashboard the picker would
  // open on the wrong computer.
  import { onMount } from 'svelte';
  import { pickFolder, allowFolder } from '../../shared/own-folder.js';
  let { newer = false } = $props();
  let st = $state(null), msg = $state(''), busy = $state(false), hidden = $state(false);
  const load = async () => { try { const r = await chrome.runtime.sendMessage({ type: 'self-update:status' }); if (r && !r.error) st = { ...r, note: r.state === 'done' ? null : r.error }; else st = null; } catch { st = null; } };
  onMount(() => {
    if (location.protocol !== 'chrome-extension:' || typeof showDirectoryPicker !== 'function' || chrome.runtime.getManifest().update_url) return;
    fetch(chrome.runtime.getURL('bootstrap.json')).then((r) => { if (r.ok) load(); }, () => {});
  });
  async function act(f) { busy = true; msg = ''; try { await f(); } catch (e) { msg = String(e?.message || e); } busy = false; await load(); }
  const pick = () => act(async () => {
    const r = await pickFolder();
    if (r === 'wrong-folder') msg = 'That is not the folder Bae runs from. Choose the folder you unzipped bae.zip into, the one with manifest.json in it.';
  });
  const allow = () => act(async () => { if ((await allowFolder()) !== 'granted') msg = 'Not allowed, so Bae stays on this version until you allow it.'; });
  const update = () => act(async () => {
    const r = await chrome.runtime.sendMessage({ type: 'self-update:now' });
    if (r?.state !== 'written') msg = r?.why || r?.error || 'There is nothing to install yet.';
  });
</script>

{#if st && !hidden && (st.permission !== 'granted' || newer || msg)}
  <div class="su" role="status">
    {#if st.permission === 'none'}
      <span><strong>Let Bae update itself.</strong> Choose the folder you unzipped Bae into, then press Allow when Chrome asks.</span>
      <button onclick={pick} disabled={busy}>Choose the folder</button>
    {:else if st.permission !== 'granted'}
      <span><strong>Let Bae update itself.</strong> Press the button and choose <strong>Allow on every visit</strong>. You won't be asked again.</span>
      <button onclick={allow} disabled={busy}>Allow</button>
    {:else if newer}
      <span><strong>A new version of Bae is ready.</strong> It installs by itself when you are not using Bae. Your data stays.</span>
      <button onclick={update} disabled={busy}>{busy ? 'Updating…' : 'Update now'}</button>
    {/if}
    {#if msg || st.note}<span class="note">{msg || `The last try failed: ${st.note}`}</span>{/if}
    <button class="later" onclick={() => (hidden = true)}>Later</button>
  </div>
{/if}

<style>
  .su { flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 16px; padding: 12px 18px; background: #e8eef7; color: #1c1c28; font-size: 16px; }
  .su button { font: 600 15px system-ui, sans-serif; background: #1f3a5f; color: #fff; border: 1px solid #1f3a5f; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
  .su button:disabled { opacity: .6; cursor: default; }
  .su .later { background: transparent; color: #1f3a5f; }
  .note { color: #b3261e; font-weight: 600; }
</style>
