<script>
  import baeIcon from '../icons/bae-48.png';
  // Engine dashboard SHELL (#431 step 1, doc:ext-ui-review). ONE navigation model: a SCOPE switch (Engine, or one
  // app) and the SAME screen kinds at every scope (Overview, Data, Targets, Recurring, P2P, Config, Logs), plus engine-only
  // TOOLS (Apps, DB, Assistant). URL: #/?scope=engine|<slug>&tab=<kind>, or #/?tool=<id>. The pre-#431 #/?eview=… and
  // #/?app=… links were rewritten on load until 12-09 (a week after the URL moves); now they land on the default screen.
  // Step 1 mounts the EXISTING views under their new places; later steps replace them one screen kind at a time.
  // An app's own dashboard (sandboxed iframe, loaded from its DB package via the broker) is its Overview for now.
  import { onMount } from 'svelte';
  import { query, snapTablesByApp } from '../db/api.js';
  import LogsView from './views/LogsView.svelte';
  import DbInfo from './views/DbInfo.svelte';
  import AppsView from './views/AppsView.svelte';
  import SnapshotsView from './views/SnapshotsView.svelte';
  import ParsersPanel from './lib/ParsersPanel.svelte';
  import TableBrowser from './lib/TableBrowser.svelte';
  import { readViewKey, writeViewKey } from './lib/view-state.js';
  import ConfigTab from './views/ConfigTab.svelte';
  import { readPackage, appName } from '../shared/setup-state.js';
  import SetupPanel from './views/SetupPanel.svelte';
  import SelfUpdateBar from './views/SelfUpdateBar.svelte';
  import HomeView from './views/HomeView.svelte';
  import EngineTargets from './views/EngineTargets.svelte';
  import EngineRecurring from './views/EngineRecurring.svelte';
  import AppLogs from './views/AppLogs.svelte';
  import MetaEditor from './views/MetaEditor.svelte';
  import EngineTrust from './views/EngineTrust.svelte';
  import LlmView from './views/LlmView.svelte';

  const KINDS = [
    { id: 'overview', label: 'Overview' },
    { id: 'data',     label: 'Data' },       // snapshot tables: run, dump/analyze/ingest (Snapshots' first four sub-tabs)
    { id: 'targets',  label: 'Targets' },
    { id: 'recurring', label: 'Recurring' }, // what runs again and again: collection rounds, derived tables, imports/exports, engine jobs (#1164/2)
    { id: 'trust',    label: 'Trust' },      // who committed to the engine and the apps, whom the user trusts, peers that lost code trust (#1220)
    { id: 'p2p',      label: 'P2P' },        // peers, seeds, downloads (Snapshots → Network)
    { id: 'config',   label: 'Config' },     // export/import + remotes (the old Config and Export tabs)
    { id: 'logs',     label: 'Logs' },
  ];
  const KIND_IDS = KINDS.map((k) => k.id);
  const TOOLS = [
    { id: 'apps',      label: 'Apps' },
    { id: 'db',        label: 'DB' },        // Info / SQL / HTTP-log retire (DbInfo sub-tabs)
    { id: 'assistant', label: 'Assistant' }, // local-LLM chat (the maintainer, 11-29: keep, under Tools)
  ];
  const TOOL_IDS = TOOLS.map((t) => t.id);
  const TRANSFER_SUBTABS = ['dump', 'analyze', 'ingest'];
  // DATA tab (#431 step 3, doc:ext-ui-review mapping): 'tables' = the rowid-paged table browser, 'snapshot' = the
  // snapshot run and its history, 'transfer' = manual Dump / Analyze / Ingest in one sub-tab. In the URL as dsub. Old
  // links still land right: stab=snapshot opens the snapshot run, stab=dump/analyze/ingest opens transfer.
  const DATA_SUBS = [{ id: 'tables', label: 'Tables' }, { id: 'snapshot', label: 'Snapshot run' }, { id: 'transfer', label: 'Transfer' }];
  // Read on load AND on every hashchange, so a link or an edited hash that changes only dsub/stab switches the sub-tab.
  function dataSubFromHash() {
    const raw = hashParams().get('dsub') || '';
    if (/^app:[a-z0-9_-]+$/i.test(raw)) return raw;   // an app panel (manifest.dashboard.panels.data)
    const oldStab = hashParams().get('stab');
    return oldStab === 'snapshot' ? 'snapshot'
      : readViewKey('dsub', ['tables', 'snapshot', 'transfer'], TRANSFER_SUBTABS.includes(oldStab) ? 'transfer' : 'tables');
  }
  let dataSub = $state(dataSubFromHash());
  // TARGETS tab at app scope (#431 step 4): the app's manifest.dashboard.panels.targets, picked by tsub (first by default).
  let targetsSub = $state(hashParams().get('tsub') || '');
  // A targets panel: a screen change, so PUSH, like pickDataSub; the panel effect then applies the panel's state.
  function pickTargetsSub(id) {
    const h = hashParams(); h.set('tsub', id);
    history.pushState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
    targetsSub = id;
  }
  function pickDataSub(id) {
    if (!String(id).startsWith('app:')) { dataSub = id; writeViewKey('dsub', id === 'tables' ? null : id); return; }
    // An app panel: a screen change, so PUSH (Back returns to the previous sub-tab), and the app substate becomes the
    // panel's declared initial state (dev-a: filters inside a panel keep replacing; the panel switch itself pushes).
    const panelDef = appPanels('data').find((p) => `app:${p.id}` === id);
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);
    h.set('dsub', id);
    for (const [k, v] of Object.entries(panelDef?.state || {})) if (v != null && v !== '' && typeof v !== 'object') h.set(k, String(v));
    history.pushState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
    dataSub = id;
  }

  // ENGINE UPDATE BADGE. An install that may not write its own folder yet (SelfUpdateBar, #37/18) stays stale
  // until the user allows that or re-installs by hand. The Apps view carries the full banner + instructions; this
  // dot is what makes them LOOK there — otherwise the notice is invisible unless they happen to open
  // that tab. Same conservative rule as the banner: only when both shas are known and differ.
  let engineUpdate = $state(false);
  async function checkEngineUpdate() {
    try {
      const r = await query(
        // installed_sha IS the engine repo's current version in this DB (there is no `head` column —
        // the scraper table has installed_sha; refs live in scraper_git_ref).
        `SELECT (SELECT value FROM _meta WHERE key='running_build_sha')          AS running,
                (SELECT installed_sha FROM scraper WHERE scraper_id='engine')    AS head`);
      const running = String(r?.rows?.[0]?.running || '');
      const head = String(r?.rows?.[0]?.head || '');
      let differ = !!running && running !== 'unknown' && !!head
        && !running.startsWith(head.slice(0, 12)) && !head.startsWith(running.slice(0, 12));
      // Newer only (12-16): the available engine must be committed after the running build was made, as in the banner.
      if (differ) {
        const ct = await chrome.runtime.sendMessage({ type: 'scraper:commit-time', sha: head });
        const stamp = Number((await (await fetch(chrome.runtime.getURL('build-stamp.txt'))).text()).trim());
        // ...and its published build is not the one running (same Build-Stamp = same extension, 12-17)
        differ = !!ct?.ms && stamp > 0 && ct.ms > stamp && !(ct.buildStamp != null && ct.buildStamp === stamp);
      }
      engineUpdate = differ;
    } catch { engineUpdate = false; }
  }

  let apps = $state([]);          // [{slug, hasDashboard}]
  // NAVBAR APP PICKER (the maintainer 12-16: "with all apps enabled the navbar is overflowed ... if we have more than 3 enabled apps
  // show them as a select at the menu, and show with logo in both variants"). Logo and display name per app come from
  // the gallery (scraper:gallery, cached per installed sha in the worker) and are kept in localStorage so a refresh draws
  // them at once. Up to APP_TABS_MAX apps stay plain tabs; more become one picker.
  const APP_TABS_MAX = 3;
  const NAV_ICONS_KEY = 'nav_icons_v1';
  let appMeta = $state((() => { try { return JSON.parse(localStorage.getItem(NAV_ICONS_KEY) || '{}') || {}; } catch { return {}; } })());
  let appMenuOpen = $state(false);
  // Type-to-filter in the picker (the maintainer 12-16: "make app selection in nav work with autocomplete"): matches the
  // display name or slug anywhere; Enter opens the highlighted match, arrows move, Esc closes.
  let appQuery = $state('');
  let appHi = $state(0);
  const appMatches = $derived.by(() => {
    const q = appQuery.trim().toLowerCase();
    const all = [...apps].sort((x, y) => appLabel(x.slug).localeCompare(appLabel(y.slug)));
    if (!q) return all;
    const starts = all.filter((a) => appLabel(a.slug).toLowerCase().startsWith(q) || a.slug.startsWith(q));
    const rest = all.filter((a) => !starts.includes(a) && (appLabel(a.slug).toLowerCase().includes(q) || a.slug.includes(q)));
    return [...starts, ...rest];
  });
  function openAppMenu() { appMenuOpen = !appMenuOpen; appQuery = ''; appHi = 0; }
  function appPick(slug) { appMenuOpen = false; appQuery = ''; pickScope(slug); }
  function appKey(e) {
    if (e.key === 'Escape') { appMenuOpen = false; return; }
    if (e.key === 'ArrowDown') { appHi = Math.min(appHi + 1, appMatches.length - 1); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { appHi = Math.max(appHi - 1, 0); e.preventDefault(); }
    else if (e.key === 'Enter' && appMatches[appHi]) { appPick(appMatches[appHi].slug); e.preventDefault(); }
  }
  const focusOnMount = (el) => { setTimeout(() => el.focus(), 0); };
  const appLabel = (slug) => appMeta[slug]?.name || slug;
  async function loadAppMeta() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'scraper:gallery' });
      if (!Array.isArray(r?.apps)) return;
      const m = {};
      for (const a of r.apps) if (!a.offered) m[a.slug] = { name: a.gallery?.name || a.name || a.slug, icon: a.icon || null };
      appMeta = m;
      try { localStorage.setItem(NAV_ICONS_KEY, JSON.stringify(m)); } catch { /* quota: draw from memory only */ }
    } catch { /* worker busy: keep the cached logos */ }
  }
  let prefixOf = $state({});      // app slug -> table prefix (from snap:tables), for app-scoped Data / P2P
  let active = $state(getHash()); // { kind:'tab', scope:'engine'|<slug>, tab } | { kind:'tool', id }
  let iframeEl = $state(null);
  let dashError = $state(null);

  // Reserved top-level hash keys the host owns; everything else is the ACTIVE APP's own UI substate
  // (e.g. whatsapp's selected chat + search filters), which we persist in the SAME hash so it
  // survives a full page reload and hand back to the app on init.
  // dsub (the Data sub-tab, incl. an app panel) is the engine's: the app substate written by writeAppState must not drop it.
  const HOST_KEYS = new Set(['scope', 'tab', 'tool', 'dsub', 'tsub']);
  function hashParams() { return new URLSearchParams((location.hash || '').replace(/^#\/?\??/, '')); }

  function getHash() {
    const h = hashParams();
    const tool = h.get('tool'), scope = h.get('scope');
    if (tool === 'home') return { kind: 'tab', scope: 'engine', tab: 'overview' };   // links from the first Home build
    if (tool && TOOL_IDS.includes(tool)) return { kind: 'tool', id: tool };
    if (scope) return { kind: 'tab', scope, tab: KIND_IDS.includes(h.get('tab')) ? h.get('tab') : 'overview' };
    return null;   // resolved after apps load
  }
  // The route's own part of the hash, for writers that rebuild the rest.
  function routeBase(a) {
    if (!a) return '';
    return a.kind === 'tool' ? 'tool=' + a.id : 'scope=' + encodeURIComponent(a.scope) + '&tab=' + a.tab;
  }
  // The app whose dashboard iframe is on screen: an app scope on its Overview.
  // APP PANELS (#431 step 3, contract agreed with dev-a in board thread 6029). An app lists panels per screen kind in
  // manifest.dashboard.panels ({ data: [{ id, label, state }], overview: [...] }); the engine shows them after its own
  // sub-tabs. ONE app iframe per scope: mounted the first time a panel (or the whole dashboard on Overview) is needed,
  // then kept, hidden on engine sub-tabs, so switching panels never reloads the app (dev-a: the FB dashboard's first load
  // reads for 20-33 s). The panel on screen reaches the app on its own channel (init field, 'panel' message).
  const appScopeOf = (a) => (a?.kind === 'tab' && a.scope !== 'engine') ? a.scope : null;
  let appManifest = $state(null);      // the active app's manifest (from its dashboard bundle), for its panel lists
  const appPanels = (kind) => (appManifest?.dashboard?.panels?.[kind] || []).filter((p) => p && /^[a-z0-9_-]+$/i.test(p.id || ''));
  // The panel the app frame should show: '<kind>:<id>', null (the whole dashboard), or undefined (frame not on screen).
  function framePanelFor(a, sub) {
    if (!appScopeOf(a)) return undefined;
    if (a.tab === 'overview') { const o = appPanels('overview')[0]; return o ? `overview:${o.id}` : null; }
    if (a.tab === 'data' && String(sub).startsWith('app:')) return `data:${String(sub).slice(4)}`;
    if (a.tab === 'targets') {
      const ps = appPanels('targets');
      if (!ps.length) return undefined;
      return `targets:${(ps.find((p) => p.id === targetsSub) || ps[0]).id}`;
    }
    return undefined;
  }
  const framePanel = $derived(framePanelFor(active, dataSub, targetsSub));
  // A panel comes on screen (a sub-tab click, a tab switch, Back): the app substate must be the panel's declared state
  // for the keys it declares, or the app would show whatever view it last had under the new panel's name. Rewrites the
  // substate only when a declared key differs (so filters set inside the panel survive), and REPLACES: the click or
  // tab switch that brought the panel already pushed its history entry.
  function applyPanelState(p) {
    const [kind, id] = String(p || '').split(':');
    const def = kind && appPanels(kind).find((x) => x.id === id);
    const want = def?.state || {};
    const cur = getAppState();
    if (!Object.keys(want).some((k) => String(cur[k] ?? '') !== String(want[k] ?? ''))) return;
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);
    for (const [k, v] of Object.entries(want)) if (v != null && v !== '' && typeof v !== 'object') h.set(k, String(v));
    history.replaceState(null, '', location.href.split('#')[0] + '#/?' + h.toString());
  }
  let frameWanted = $state(false);     // set once this scope needed the frame; cleared on a scope change
  // Kept for the callers that ask "which app's dashboard is on screen" (open-appstate, hot reload).
  const appOnScreen = (a) => (appScopeOf(a) && framePanelFor(a, dataSub) !== undefined) ? a.scope : null;
  // The active app's substate = every hash param that isn't a host key, as a plain object.
  function getAppState() {
    const out = {};
    for (const [k, v] of hashParams()) if (!HOST_KEYS.has(k)) out[k] = v;
    return out;
  }
  function setHash(a) {
    location.hash = '#/?' + routeBase(a);
  }
  // Keys whose change is a real NAVIGATION (a new place → deserves a browser history entry so Back
  // returns here). Everything else (search text, filter toggles) is INCIDENTAL state that should NOT
  // pollute history — otherwise Back steps through every keystroke instead of the previous view/item.
  // Computed lazily (a function, NOT a module-level const) — `bundle` is declared further down, so a
  // const referencing it here would hit the temporal-dead-zone and crash the whole host on load.
  // Apps name their nav keys via manifest.dashboard.navKeys; sensible defaults cover the WA dashboard.
  function navKeys() {
    return new Set([
      ...((bundle?.manifest?.dashboard?.navKeys) || []),
      'view', 'chat', 'msg', 'pk', 'pid',   // WA: active screen / open chat / message / person / cross-channel
    ]);
  }
  // Merge the app's reported substate into the hash WITHOUT disturbing the host keys (scope/tab/tool).
  // Empty values are dropped so the URL stays clean. PUSHES a history entry only when a NAV key changed;
  // otherwise REPLACES in place (hashchange still fires; active app id unchanged so no iframe remount).
  function writeAppState(state) {
    const prev = getAppState();                       // current app substate (before this write)
    const h = hashParams();
    for (const k of [...h.keys()]) if (!HOST_KEYS.has(k)) h.delete(k);   // clear old app substate
    for (const [k, v] of Object.entries(state || {})) if (v != null && v !== '') h.set(k, v);
    const activeNow = getHash();
    const base = routeBase(activeNow);
    const rest = [...h.entries()].filter(([k]) => !HOST_KEYS.has(k)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    const nextHash = '#/?' + [base, rest].filter(Boolean).join('&');
    if (nextHash === location.hash) return;
    // Did any NAV key actually change value? If so, PUSH (Back returns to the prior place); else REPLACE.
    const next = {}; for (const [k, v] of h.entries()) if (!HOST_KEYS.has(k)) next[k] = v;
    let navChanged = false;
    for (const k of navKeys()) if (String(prev[k] || '') !== String(next[k] || '')) { navChanged = true; break; }
    const url = location.href.split('#')[0] + nextHash;
    if (navChanged) history.pushState(null, '', url);
    else history.replaceState(null, '', url);
    // pushState/replaceState do NOT fire hashchange; re-derive the active app id ourselves (no-op if same).
    active = getHash() || defaultActive();
  }
  // Back/Forward through our pushState entries fires POPSTATE (not hashchange). Re-derive the active
  // app AND push the restored substate down into the sandbox so the app repaints to that place.
  function onPopState() {
    active = getHash() || defaultActive();
    dataSub = dataSubFromHash();
    targetsSub = hashParams().get('tsub') || '';
    try { iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'appstate', appState: getAppState() }, '*'); } catch {}
  }

  // ---- broker: relay the sandboxed app dashboard's chrome.runtime.* to the real one ----
  let bundle = null, sandboxReady = false, initPosted = false, bundleSlug = null;
  // APP DATA GUARD (#1158/1): the app whose code runs in each sandbox frame, recorded when its bundle is handed over.
  // Every message the frame forwards is stamped __app = that slug (overwriting whatever the app put there), so the engine
  // runs its SQL as that app and the authorizer keeps it out of other private apps' tables. Unknown frame = '?'.
  const frameApp = new WeakMap();
  function initSandbox() {
    if (!sandboxReady || !bundle || !iframeEl?.contentWindow) return;
    // Post 'init' AT MOST ONCE per loaded bundle. initSandbox() is called from BOTH
    // loadAppDashboard() (bundle arrived) and the 'sandbox-ready' handler — by design, since either
    // can complete last. But once both have happened, a second call posts a SECOND init, and the
    // sandbox eval'd the bundle again ⇒ the app mounted twice ⇒ the dashboard rendered DUPLICATED
    // (observed on Instagram). loadAppDashboard() resets this when switching apps.
    if (initPosted) return;
    initPosted = true;
    // The panel's declared state, applied HERE as well as in the panel effect: a direct link to a data panel
    // (dsub=app:listings, no view=) makes the panel known before the manifest is, so the effect found no definition
    // and set nothing, and the app opened on its default view (dev-a, board 6092: 'Cars has no overview view').
    // The bundle, and so the manifest, is always here by now.
    if (framePanel) applyPanelState(framePanel);
    frameApp.set(iframeEl.contentWindow, bundleSlug || '?');
    iframeEl.contentWindow.postMessage({
      __appdash: true, kind: 'init', code: bundle.code,
      manifest: { ...(bundle.manifest || {}), __id: chrome.runtime.id, version: chrome.runtime.getManifest().version },
      baseUrl: chrome.runtime.getURL(''),
      appState: getAppState(),      // restore the app's URL-persisted UI substate (selected chat, filters…)
      panel: framePanel ?? null,    // the panel on screen ('<kind>:<id>'), null = the whole dashboard
      // Absolute top-frame URL (minus hash) so the app can build SHAREABLE permalinks to its own
      // deep state — the sandboxed iframe can't read the top location itself (cross-origin).
      permalinkBase: location.href.split('#')[0],
    }, '*');
  }
  async function loadAppDashboard(slug) {
    // Reset initPosted too — switching apps MUST be allowed to init the (reloaded) sandbox again;
    // the once-guard is per loaded bundle, not for the lifetime of the shell.
    dashError = null; bundle = null; bundleSlug = null; sandboxReady = false; initPosted = false; appManifest = null;
    const ticket = ++dashLoadTicket;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:dashboard-bundle', slug });
      // The user switched apps while this (slow, e.g. a big yad2 bundle) reply was on its way: drop it, or the old app's
      // code would be handed to the new app's frame and its dashboard shown under the new app's tab.
      if (ticket !== dashLoadTicket || appScopeOf(active) !== slug) return;
      if (res?.none) { dashError = 'none'; return; }   // ships no dashboard: placeholder, not an error
      if (!res || res.error) throw new Error(res?.error || 'no dashboard bundle');
      bundle = res; bundleSlug = slug; appManifest = res.manifest || null; initSandbox();
    } catch (e) { if (ticket === dashLoadTicket) dashError = e.message; }
  }
  let dashLoadTicket = 0;

  function onMessage(e) {
    const d = e.data;
    if (d && d.__appdash && iframeEl && e.source === iframeEl.contentWindow) {
      if (d.kind === 'sandbox-ready') { sandboxReady = true; initSandbox(); }
      else if (d.kind === 'sendMessage') {
        // Reply to the window that ASKED (e.source), not iframeEl: the response arrives after an async DB
        // round-trip, and if the user switched to an engine view (e.g. Sync) meanwhile the app iframe is gone,
        // iframeEl is null, and 'iframeEl.contentWindow' threw an unhandled rejection (2026-10-14, eview=sync).
        const src = e.source;
        const reply = (result) => { try { src?.postMessage({ __appdash: true, kind: 'response', id: d.id, result }, '*'); } catch {} };
        // App dashboards may not change this instance's relay (ICE) config (board #43); same rule as the SW's for collectors.
        const m = d.msg || {};
        if (m.type === 'ice:set' || (m.type === 'set-storage' && Object.keys(m.items || {}).some((k) => /^p2p_ice/.test(k)))) {
          reply({ error: `${m.type}: not allowed from app code` });
          return;
        }
        chrome.runtime.sendMessage({ ...m, __app: frameApp.get(src) || '?' }).then(reply, (err) => reply({ error: String(err?.message) }));
      } else if (d.kind === 'open-url') {
        // OPEN A LINK ON THE APP'S BEHALF. An <a target="_blank"> INSIDE the sandboxed iframe opens a
        // tab that INHERITS THE SANDBOX (our sandbox CSP grants allow-popups but deliberately NOT
        // allow-popups-to-escape-sandbox). A sandboxed browsing context is not a normal top-level
        // one, so any site sending `X-Frame-Options: DENY` — instagram.com does — refuses to load and
        // the user gets ERR_BLOCKED_BY_RESPONSE. Typing the same URL by hand works, which is exactly
        // the sandbox difference.
        //
        // The fix is NOT to add allow-popups-to-escape-sandbox: that would weaken the sandbox for ALL
        // app dashboards, which run PEER-DISTRIBUTED code we do not control. Instead the host — a
        // normal extension page — opens the tab, so it is never sandboxed.
        //
        // http/https ONLY: the message crosses from sandboxed app code, so treat it as untrusted and
        // never let it reach javascript:, data:, file: or chrome-extension: URLs.
        try {
          const u = new URL(String(d.url || ''));
          if (u.protocol === 'http:' || u.protocol === 'https:') chrome.tabs.create({ url: u.href });
        } catch { /* malformed url — ignore rather than open anything */ }
      } else if (d.kind === 'download') {
        // SAVE AN APP'S EXPORT (#1158/1). The sandbox has no allow-downloads (it runs peer-distributed code), so the
        // host saves the file. Untrusted input: text only, at most 50 MB, a plain file name, a text/* or JSON type.
        try {
          const text = String(d.text ?? '');
          if (text.length > 50 * 1024 * 1024) throw new Error('export too large');
          const name = String(d.name || 'export.txt').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'export.txt';
          const mime = /^(text\/[\w.+-]+|application\/json)$/.test(String(d.mime)) ? String(d.mime) : 'text/plain';
          const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }));
          const a = document.createElement('a');
          a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (err) { console.warn('[shell] app download refused:', err?.message); }
      } else if (d.kind === 'open-appstate') {
        // OPEN ONE OF THE APP'S OWN SCREENS IN A NEW TAB (ctrl/cmd/middle-click on an in-app link, 2026-10-20).
        // A link inside the sandboxed iframe can't do it: the new tab would inherit the sandbox (and lose the
        // extension APIs), and open-url only takes http(s). The host builds the URL itself, for the ACTIVE app
        // only, from the given state's simple values, so the message can only point at this dashboard.
        try {
          const activeNow = getHash();
          if (appOnScreen(activeNow)) {
            const q = new URLSearchParams({ scope: activeNow.scope, tab: 'overview' });
            for (const [k, v] of Object.entries(d.state || {})) if (!HOST_KEYS.has(k) && v != null && v !== '' && typeof v !== 'object') q.set(k, String(v));
            const url = location.href.split('#')[0] + '#/?' + q.toString();
            if (globalThis.chrome?.tabs?.create) chrome.tabs.create({ url, active: false });
            else window.open(url, '_blank', 'noopener');
          }
        } catch { /* never let a bad message break the host */ }
      } else if (d.kind === 'open-engine') {
        // AN APP LINKS TO AN ENGINE SCREEN (#1162: "waiting for your approval" links straight to Apps > Data access).
        // Untrusted input: only the listed screens; the asking app comes from the frame, not from the message.
        const ENGINE_SCREENS = { access: 'access', updates: 'updates', installed: 'installed', apps: 'gallery' };
        const at = ENGINE_SCREENS[String(d.screen || '')];
        const who0 = frameApp.get(e.source);
        if (String(d.screen || '') === 'recurring' && who0 && /^[a-z0-9_-]+$/i.test(who0)) {
          // the asking app's own Recurring tab (#1164/2)
          history.pushState(null, '', location.href.split('#')[0] + '#/?' + new URLSearchParams({ scope: who0, tab: 'recurring' }).toString());
          active = getHash() || defaultActive();
        } else if (at) {
          const q = new URLSearchParams({ tool: 'apps' });
          if (at !== 'gallery') q.set('atab', at);
          const who = frameApp.get(e.source);
          if (who && /^[a-z0-9_-]+$/i.test(who)) q.set('afor', who);
          history.pushState(null, '', location.href.split('#')[0] + '#/?' + q.toString());
          active = getHash() || defaultActive();
        }
      } else if (d.kind === 'set-appstate') {
        // The app reported its UI substate (selected chat, filters…) — persist it in the top-frame
        // hash so it survives a full page reload. Host owns the URL; the sandboxed iframe can't.
        writeAppState(d.state);
      } else if (d.kind === 'error') { dashError = d.error; }
    }
  }
  // relay runtime broadcasts down into the sandbox (p2p:state, snap:progress, …).
  // Also re-sync the enabled-app list on any broadcast: an app can be ENABLED after the shell
  // first loaded (a fresh consumer auto-enables facebook only once P2P delivers the bundle — well
  // after onMount), and without a re-sync the navbar would stay stuck on "no enabled app" until a
  // manual page reload (the exact symptom). Broadcasts (p2p:state etc.) fire often, so this keeps
  // the tab list current cheaply; a slow interval below is the belt-and-suspenders fallback.
  // COALESCED (2026-10-18): during seed builds snap:progress/p2p:state broadcast several times a
  // second, and calling syncApps() on each ran scraper:list-summaries ~3x/s (130 in 40s, measured) —
  // HIGH-priority, so it queued ahead of capture inserts and SELECT 1 probes and wedged the DB queue
  // for minutes (PROBE-FAIL alarms). At most one in flight, at most once per 5s; a broadcast inside
  // the window schedules one trailing sync so a just-enabled app still shows up promptly.
  let _syncInFlight = false, _syncLastAt = 0, _syncTrailing = null;
  function syncAppsCoalesced() {
    if (_syncInFlight || _syncTrailing) return;
    const wait = 5000 - (Date.now() - _syncLastAt);
    const run = async () => {
      _syncTrailing = null; _syncInFlight = true; _syncLastAt = Date.now();
      try { await syncApps(); } finally { _syncInFlight = false; }
    };
    if (wait <= 0) run(); else _syncTrailing = setTimeout(run, wait);
  }
  function onRuntimeMsg(m) {
    iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'broadcast', msg: m }, '*');
    syncAppsCoalesced();
  }

  // THE NAVBAR DRAWS FROM THE LAST KNOWN LIST AT ONCE (#1000, the maintainer 12-15: "any way to make the apps list in the
  // navbar quicker to load when refreshing the page?"). The real list comes from scraper:list-summaries, which builds a
  // git-store summary per app on the single DB connection (~0.3-1.2 s idle, longer behind capture), and on a refresh
  // the worker may not answer for a while. So every real answer is kept in localStorage (this extension page's own
  // storage, ~7 KB of slugs/heads, no data) and drawn first on the next load; the real answer replaces it moments later.
  const NAV_APPS_KEY = 'nav_apps_v1';
  function cachedApps() {
    try { const a = JSON.parse(localStorage.getItem(NAV_APPS_KEY) || 'null'); return Array.isArray(a) ? a.filter(x => x && typeof x.slug === 'string') : []; } catch { return []; }
  }
  function rememberApps(list) { try { localStorage.setItem(NAV_APPS_KEY, JSON.stringify(list)); } catch {} }

  // One-shot read of the current enabled-app set. Only OVERWRITES `apps` when it gets a real
  // answer (a scrapers array back from the worker); a failed/empty fetch leaves the list alone so
  // a transient worker hiccup can't blank an already-populated navbar.
  async function syncApps() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
      if (res && Array.isArray(res.scrapers)) {
        const next = res.scrapers.filter(s => s.enabled && s.slug !== 'engine');
        // Replace only if changed (stable identity avoids needless iframe churn).
        if (next.map(a => a.slug).join(',') !== apps.map(a => a.slug).join(',')) {
          apps = next;
          rememberApps(next);
          loadPrefixes();                                // an app installed while this page is open
          if (!active) {
            active = getHash() || defaultActive();
          }
        }
      }
    } catch { /* worker not ready — keep current list */ }
  }

  // Initial load: RETRY until the DB worker is up AND has produced an answer. On first page load
  // the offscreen/worker isn't ready — a single fetch returns empty and the switcher would wrongly
  // show "no enabled app". Keep retrying until we see at least one ENABLED app OR we've had several
  // stable non-empty (but all-disabled) reads (so a genuinely app-less install still resolves).
  async function loadApps() {
    let stableEmpty = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
        if (res && Array.isArray(res.scrapers)) {
          const next = res.scrapers.filter(s => s.enabled && s.slug !== 'engine');
          // Keep the drawn list's identity when the real answer matches it (no iframe churn after the cached draw).
          if (next.map(a => a.slug).join(',') !== apps.map(a => a.slug).join(',')) apps = next;
          if (next.length || res.scrapers.length) rememberApps(next);
          if (next.length) return;                       // have an enabled app — done
          if (res.scrapers.length) { if (++stableEmpty >= 6) return; }  // installed but none enabled yet — keep watching a while
        }
      } catch { /* worker not ready */ }
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Without Chrome's "Allow User Scripts" no collector runs and nothing says so: a new install collected nothing for days
  // (#37/16). Shown on every screen while an app is set to collect; it goes away by itself once the switch is on.
  let scriptsOff = $state(false), scriptsKnown = $state(false);
  let viewOnly = $state(false);         // a package made to look at data, not to collect: it never needs that switch (#37/17)
  async function checkUserScripts() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'userscripts:state' });
      scriptsKnown = typeof r?.on === 'boolean';
      if (r?.on !== false) { scriptsOff = false; return; }
      if (pkg.length && !viewOnly) { scriptsOff = true; return; }   // a package's apps are there to collect: say it before they are in
      const c = await query("SELECT 1 AS y FROM _meta WHERE key LIKE '%autocollect' AND value IN ('1','true') LIMIT 1");
      scriptsOff = (c.rows || c).length > 0;
    } catch { /* the worker is starting: the next round asks again */ }
  }
  const openScriptsSetting = () => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });

  // SETTING UP (#37/16/1, #37/17): a package names the apps it wants; their code comes over the network, a few minutes. Until
  // they are in and "Allow User Scripts" is on, SetupPanel covers the page and says what is being waited for. An app counts
  // as in when it is switched on, or was switched off by the user. Once every app was in, the engine closes the window
  // (_meta p2p_bootstrap_pending goes), and this screen never comes back.
  let pkg = $state([]);                 // [{ slug, name, done }]
  let setup = $state(false), setupSkipped = $state(false), setupRaw = $state(null);
  const setupOn = $derived(setup && !setupSkipped);
  async function sitesBlocked() {
    try { return !(await chrome.permissions.contains({ origins: chrome.runtime.getManifest().host_permissions })); } catch { return false; }
  }
  async function watchSetup() {
    const want = await readPackage();
    if (!want) return;
    viewOnly = want.viewOnly;
    const slugs = want.apps, ph = slugs.map(() => '?').join(',');
    pkg = slugs.map((slug) => ({ slug, name: appName(slug), done: false }));
    // A page opened long after the install must not flash this screen: it shows after the first answer, or after a second without one.
    const slow = setTimeout(() => { setup = true; }, 1000), openedAt = Date.now();
    let ready = false, was = -1, closed = false;
    for (;;) {
      try {
        const r = await query(`SELECT id AS s FROM scraper WHERE (enabled = 1 OR user_disabled = 1) AND id IN (${ph})
          UNION ALL SELECT '!closed' WHERE EXISTS (SELECT 1 FROM _meta WHERE key = 'bootstrap_applied') AND NOT EXISTS (SELECT 1 FROM _meta WHERE key = 'p2p_bootstrap_pending')`, slugs);
        const inn = new Set((r.rows || r).map((x) => x.s));
        closed = inn.has('!closed'); ready = true;
        pkg = pkg.map((a) => ({ ...a, done: inn.has(a.slug) }));
      } catch { /* the engine is starting */ }
      const n = pkg.filter((a) => a.done).length, all = n === pkg.length;
      if (n !== was) { was = n; syncApps(); }
      if (ready && (all || closed) && !setup) { clearTimeout(slow); await checkUserScripts(); if (!scriptsOff) { loadPrefixes(); return; } }
      setup = true; clearTimeout(slow);
      let p2p = null; try { p2p = await chrome.runtime.sendMessage({ type: 'p2p:setup' }); if (p2p?.error || !p2p?.up) p2p = null; } catch { /* starting */ }
      setupRaw = { apps: pkg, ready, needScripts: !viewOnly || scriptsOff, scriptsKnown, scriptsOff, sitesOff: !viewOnly && await sitesBlocked(), openedAt, now: Date.now(), noData: want.noData, p2p };
      if (setupSkipped) { loadPrefixes(); return; }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  onMount(async () => {
    window.addEventListener('message', onMessage);
    chrome.runtime.onMessage.addListener(onRuntimeMsg);
    // A URL typed, pasted or followed that changes only the app's own state (same app) fires hashchange: hand that state
    // to the app too, as Back/Forward does, or it keeps showing the previous screen under the new URL.
    window.addEventListener('hashchange', onPopState);
    window.addEventListener('popstate', onPopState);   // browser Back/Forward through our pushState entries
    watchSetup();
    // Draw the last known app list (and the screen in the URL) at once; loadApps() below confirms or corrects it.
    const cached = cachedApps();
    if (cached.length) { apps = cached; active = getHash() || defaultActive(); }
    await loadApps();
    loadAppMeta();
    loadPrefixes();
    // Check once on mount, then hourly: the engine sha only changes on a push/pull, so polling hard
    // would be pure load on the shared SQLite connection for a value that moves a few times a day.
    checkEngineUpdate();
    setInterval(checkEngineUpdate, 60 * 60 * 1000);
    checkUserScripts();
    setInterval(() => { if (!document.hidden) checkUserScripts(); }, 5000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUserScripts(); });
    // Prefer the hash; else default to the first app once apps are known.
    active = getHash() || defaultActive();
    // Fallback re-sync: even with no broadcasts, pick up a later enable within ~5s.
    const appPoll = setInterval(async () => {
      if (document.hidden) return;
      await syncApps();
      // An app on screen without its table prefix (it was still installing when the list was read) would say
      // "Loading its tables" until the page is reloaded: ask again.
      if (active?.kind === 'tab' && active.scope !== 'engine' && prefixOf[active.scope] == null) loadPrefixes();
    }, 15000);
    // Dev hot-reload: watch the active app's sha and remount the iframe when it changes (~1.5s).
    // 1.5s hot-reload polling ran scraper:list-summaries ~40x/min REGARDLESS of which view was open,
    // competing with capture on the single SQLite connection for a DEV convenience. 6s + hidden-tab
    // pause keeps hot-reload usable while cutting that load ~4x.
    const hotPoll = setInterval(() => { if (!document.hidden) pollDashHotReload(); }, 6000);
    return () => { clearInterval(appPoll); clearInterval(hotPoll); window.removeEventListener('message', onMessage); chrome.runtime.onMessage.removeListener(onRuntimeMsg); };
  });

  // With no screen in the URL, open Home (the maintainer 12-21): installed apps with their numbers, or the available
  // apps when none is installed. Home is the engine scope's Overview: one button, "Home", for the engine-wide screens.
  function defaultActive() { return { kind: 'tab', scope: 'engine', tab: 'overview' }; }

  // App slug -> table prefix, for the app-scoped Data and P2P tabs (SnapshotsView filters by prefix). One snap:tables
  // read (manifest-derived, no table scan); retried once later in case the worker wasn't ready, and read again when the
  // app list changes or the app on screen is missing from it.
  async function loadPrefixes() {
    for (let i = 0; i < 2; i++) {
      try {
        const m = {};
        for (const g of await snapTablesByApp()) if (g.app) m[g.app] = g.prefix || '';
        if (Object.keys(m).length) { prefixOf = m; return; }
      } catch { /* worker not ready */ }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  // Pick a scope, keeping the current screen kind (on P2P, picking Instagram shows Instagram's P2P).
  function pickScope(scope) {
    const tab = active?.kind === 'tab' ? active.tab : 'overview';
    pick({ kind: 'tab', scope, tab });
  }
  function pickTab(tab) {
    const scope = active?.kind === 'tab' ? active.scope : 'engine';
    pick({ kind: 'tab', scope, tab });
  }
  // WHOSE SCREENS (#1002, the maintainer 12-15: "what's not obvious, is that those screens are under the chosen app ... state
  // whose those screens are, of the engine or the chosen app"). The screen tabs always act on the chosen scope (the
  // engine when a tool is open, as pickTab does), so they sit in a box tinted like the chosen scope's tab, headed with its name.
  const kindsScope = $derived(active?.kind === 'tab' ? active.scope : 'engine');
  const kindsScopeLabel = $derived(kindsScope === 'engine' ? 'Home (all apps)' : kindsScope);

  // When the active app changes, (re)load its dashboard bundle. The sandbox iframe is
  // keyed on the app id (+ a reload nonce) so switching apps OR a dev hot-reload remounts a clean iframe.
  let lastAppLoaded = null;
  let dashReloadNonce = $state(0);      // bump → remounts the iframe (fresh sandbox → re-eval new bundle)
  $effect(() => {
    const slug = appScopeOf(active);
    if (slug && slug !== lastAppLoaded) {
      lastAppLoaded = slug;
      frameWanted = false;    // a new scope starts without a frame; it mounts when a panel or Overview needs it
      // give the keyed iframe a tick to mount before init
      setTimeout(() => loadAppDashboard(slug), 0);
    } else if (!slug) {
      lastAppLoaded = null; frameWanted = false;   // engine scope or a tool: the frame unmounts
    }
  });
  // Mount the frame the first time this scope shows a panel; tell a running app when the panel changes.
  let lastPanelSent;
  $effect(() => {
    const p = framePanel;
    if (p === undefined) return;
    if (!frameWanted) { applyPanelState(p); frameWanted = true; lastPanelSent = p; return; }   // init will carry it
    if (p === lastPanelSent) return;
    lastPanelSent = p;
    applyPanelState(p);
    try { iframeEl?.contentWindow?.postMessage({ __appdash: true, kind: 'panel', panel: p, appState: getAppState() }, '*'); } catch {}
  });

  // ---- DEV HOT-RELOAD ----
  // Poll the active app's installed_sha; when it changes (a dev `./app <slug> push` + enable, or a
  // watcher), remount the iframe so the freshly-checked-out dashboard bundle re-evals — no page
  // reload, no engine restart. Cheap (one summary query); harmless in production (sha rarely changes).
  let lastDashSha = null;
  async function pollDashHotReload() {
    const slug = appOnScreen(active);
    if (!slug) { lastDashSha = null; return; }
    try {
      const res = await chrome.runtime.sendMessage({ type: 'scraper:list-summaries' });
      const me = (res?.scrapers || []).find(s => s.slug === slug);
      const sha = me?.installedHead || me?.head || null;   // head is the advertised master (#20/5), not what runs
      if (sha == null) return;
      if (lastDashSha == null) { lastDashSha = sha; return; }   // first observation: baseline, don't reload
      if (sha !== lastDashSha) {
        lastDashSha = sha;
        dashReloadNonce++;                                      // remount iframe
        setTimeout(() => loadAppDashboard(slug), 0);            // re-fetch the new bundle after remount
      }
    } catch { /* worker busy — try next tick */ }
  }

  function pick(a) { active = a; setHash(a); }
</script>

<div class="shell">
  <header class="engine-header">
    <img class="brand" src={baeIcon} alt="Bae" title="Bae - Browser App Engine" />
    <div class="scopes">
      <button class="tab" class:active={active?.kind === 'tab' && active.scope === 'engine'} onclick={() => pickScope('engine')}>Home</button>
      <span class="divider"></span>
      {#if apps.length <= APP_TABS_MAX}
        {#each apps as a (a.slug)}
          <button class="tab app" class:active={active?.kind === 'tab' && active.scope === a.slug}
            onclick={() => pickScope(a.slug)}>{#if appMeta[a.slug]?.icon}<img class="app-ico" src={appMeta[a.slug].icon} alt="" />{/if}{appLabel(a.slug)}</button>
        {/each}
      {:else}
        {@const cur = active?.kind === 'tab' && active.scope !== 'engine' ? active.scope : ''}
        <div class="app-picker">
          <button class="tab app" class:active={!!cur} onclick={openAppMenu} title="Choose an app ({apps.length} enabled)">
            {#if cur && appMeta[cur]?.icon}<img class="app-ico" src={appMeta[cur].icon} alt="" />{/if}{cur ? appLabel(cur) : `Apps (${apps.length})`} ▾
          </button>
          {#if appMenuOpen}
            <div class="app-menu-backdrop" role="presentation" onclick={() => (appMenuOpen = false)}></div>
            <div class="app-menu" role="menu">
              <input class="app-search" placeholder="Type to find an app…" bind:value={appQuery} oninput={() => (appHi = 0)} onkeydown={appKey} use:focusOnMount />
              {#if !appMatches.length}<span class="app-none">No app matches “{appQuery}”</span>{/if}
              {#each appMatches as a, i (a.slug)}
                <button class="app-item" class:on={cur === a.slug} class:hi={i === appHi && appQuery} role="menuitem" onmouseenter={() => (appHi = i)} onclick={() => appPick(a.slug)}>
                  {#if appMeta[a.slug]?.icon}<img class="app-ico" src={appMeta[a.slug].icon} alt="" />{:else}<span class="app-ico app-ico-blank">{appLabel(a.slug).slice(0, 1)}</span>{/if}
                  <span>{appLabel(a.slug)}</span>
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
      {#if apps.length === 0}<span class="hint">no enabled app</span>{/if}
    </div>
    <span class="sep"></span>
    <div class="kinds" class:scoped={active?.kind === 'tab'} title="These screens belong to {kindsScopeLabel}">
      <span class="kinds-of">{kindsScopeLabel} ›</span>
      {#each KINDS.filter((k) => !(k.id === 'p2p' && apps.find((a) => a.slug === active?.scope)?.private)) as k (k.id)}
        <button class="tab" class:active={active?.kind === 'tab' && active.tab === k.id} onclick={() => pickTab(k.id)}>{k.label}</button>
      {/each}
    </div>
    <div class="tools" title="Engine tools">
      <span class="tools-of">engine:</span>
      {#each TOOLS as t (t.id)}
        <button class="tab tool" class:active={active?.kind === 'tool' && active.id === t.id}
          onclick={() => pick({ kind: 'tool', id: t.id })}>{t.label}{#if t.id === 'apps' && engineUpdate}<span class="updot" title="A newer version of the extension is available — open Apps for the update instructions">●</span>{/if}</button>
      {/each}
    </div>
  </header>
  {#if scriptsOff && !setupOn}
    <div class="scripts-off" role="alert">
      <strong>Nothing is being collected.</strong>
      <span>Chrome is blocking it. Press the button and turn on <strong>Allow User Scripts</strong> on the page that opens.</span>
      <button onclick={openScriptsSetting}>Open the setting</button>
    </div>
  {/if}

  {#if !setupOn && !scriptsOff}<SelfUpdateBar newer={engineUpdate} />{/if}

  {#if setupOn}
    <div class="setup-wrap"><SetupPanel raw={setupRaw || { apps: pkg, ready: false, needScripts: !viewOnly, openedAt: Date.now() }} onOpenSetting={openScriptsSetting} onDone={() => { setupSkipped = true; }} /></div>
  {/if}
  <main class:behind={setupOn}>
    {#if active?.kind === 'tool'}
      {#if active.id === 'apps'}<AppsView />
      {:else if active.id === 'db'}<DbInfo />
      {:else if active.id === 'assistant'}<LlmView />{/if}
    {:else if active?.kind === 'tab' && active.scope === 'engine'}
      {#if active.tab === 'overview'}
        <HomeView onOpenApp={(slug) => pick({ kind: 'tab', scope: slug, tab: 'overview' })} onOpenApps={() => pick({ kind: 'tool', id: 'apps' })} />
      {:else if active.tab === 'targets'}
        <EngineTargets onOpenApp={(slug) => pick({ kind: 'tab', scope: slug, tab: 'targets' })} />
      {:else if active.tab === 'recurring'}
        <EngineRecurring scope="engine" onOpenApp={(slug) => pick({ kind: 'tab', scope: slug, tab: 'recurring' })} />
      {:else if active.tab === 'trust'}<EngineTrust />
      {:else if active.tab === 'data'}
        <div class="data-subs">{#each DATA_SUBS as d (d.id)}<button class:on={dataSub === d.id} onclick={() => pickDataSub(d.id)}>{d.label}</button>{/each}</div>
        {#if dataSub === 'tables'}<TableBrowser scope="engine" />
        {:else}{#key dataSub}<SnapshotsView scope="engine" only={dataSub === 'snapshot' ? ['snapshot'] : TRANSFER_SUBTABS} />{/key}{/if}
      {:else if active.tab === 'p2p'}<SnapshotsView scope="engine" only={['network']} />
      {:else if active.tab === 'config'}<ConfigTab />
      {:else if active.tab === 'logs'}<LogsView />{/if}
    {:else if active?.kind === 'tab'}
      {#if active.tab === 'overview'}
        {#if dashError}
          <!-- The selected app ships no dashboard (or it failed to load). Show a placeholder
               instead of an iframe — a stale iframe would keep rendering the PREVIOUS app's UI
               (e.g. yad2's seeds under the Facebook tab). -->
          <div class="no-dash">
            <p><strong>{active.scope}</strong> ships no dashboard UI.</p>
            <p>Its tables are on <button class="link" onclick={() => pickTab('data')}>Data</button> and its seeds on
               <button class="link" onclick={() => pickTab('p2p')}>P2P</button>, scoped to this app.</p>
          </div>
        {/if}
        <!-- otherwise the app frame below shows the whole dashboard (or the app's overview panel) -->
      {:else if (active.tab === 'data' || active.tab === 'p2p') && prefixOf[active.scope] == null}
        <div class="pending-kind"><p>Loading {active.scope}'s tables…</p></div>
      {:else if active.tab === 'data'}
        {#key active.scope}
          <div class="data-subs">{#each DATA_SUBS as d (d.id)}<button class:on={dataSub === d.id} onclick={() => pickDataSub(d.id)}>{d.label}</button>{/each}
            {#if appPanels('data').length}<span class="subs-sep"></span>{/if}
            {#each appPanels('data') as p (p.id)}<button class="panel" class:on={dataSub === `app:${p.id}`} onclick={() => pickDataSub(`app:${p.id}`)}>{p.label || p.id}</button>{/each}</div>
          {#if String(dataSub).startsWith('app:')}
            {#if dashError}<div class="no-dash"><p><strong>{active.scope}</strong>'s dashboard didn't load: {dashError}</p></div>{/if}
            <!-- the app frame below shows this panel -->
          {:else}
            <ParsersPanel slug={active.scope} />
            {#if dataSub === 'tables'}<TableBrowser scope={prefixOf[active.scope]} />
            {:else}{#key dataSub}<SnapshotsView scope={prefixOf[active.scope]} only={dataSub === 'snapshot' ? ['snapshot'] : TRANSFER_SUBTABS} />{/key}{/if}
          {/if}
        {/key}
      {:else if active.tab === 'p2p'}
        {#key active.scope}<SnapshotsView scope={prefixOf[active.scope]} only={['network']} />{/key}
      {:else if active.tab === 'config'}
        {#key active.scope}<MetaEditor scope={active.scope} />{/key}
      {:else if active.tab === 'logs' && prefixOf[active.scope] != null}
        {#key active.scope}<AppLogs slug={active.scope} prefix={prefixOf[active.scope]} />{/key}
      {:else if active.tab === 'recurring'}
        {#key active.scope}<EngineRecurring scope={active.scope} />{/key}
      {:else if active.tab === 'trust'}
        {#key active.scope}<EngineTrust scope={active.scope} />{/key}
      {:else if active.tab === 'targets' && appPanels('targets').length}
        {#if appPanels('targets').length > 1}
          <div class="data-subs">{#each appPanels('targets') as p, i (p.id)}<button class="panel" class:on={framePanel === `targets:${p.id}`} onclick={() => pickTargetsSub(p.id)}>{p.label || p.id}</button>{/each}</div>
        {/if}
        {#if dashError}<div class="no-dash"><p><strong>{active.scope}</strong>'s dashboard didn't load: {dashError}</p></div>{/if}
        <!-- the app frame below shows the targets panel -->
      {:else}
        <!-- Step 1: Targets / Config / Logs per app come in later steps (4 and 6). -->
        <div class="pending-kind">
          <h2>{KINDS.find((k) => k.id === active.tab)?.label} ({active.scope})</h2>
          <p>This screen kind isn't split out per app yet. {active.tab === 'targets' ? `${active.scope}'s targets and queues are on its` : 'For now see'}
             <button class="link" onclick={() => pickTab('overview')}>Overview</button>{active.tab === 'targets' ? '.' : ', or the engine-wide'}
             {#if active.tab !== 'targets'}<button class="link" onclick={() => pickScope('engine')}>{KINDS.find((k) => k.id === active.tab)?.label}</button>.{/if}</p>
        </div>
      {/if}
    {/if}
    {#if appScopeOf(active) && frameWanted && !dashError}
      {#key active.scope + ':' + dashReloadNonce}
        <iframe bind:this={iframeEl} title="app dashboard" src="sandbox.html" class="app-frame"
          class:in-subtab={active.tab === 'data' || (active.tab === 'targets' && appPanels('targets').length > 1)} class:hidden-frame={framePanel === undefined}></iframe>
      {/key}
    {/if}
  </main>
</div>

<style>
  /* Update dot on the Apps tab. The Apps view holds the full banner + install steps; this is the
     only thing that makes a user LOOK there, since MV3 means a stale extension never self-updates. */
  .updot { color: #d2802f; font-size: 15px; line-height: 1; margin-left: 5px; vertical-align: -1px; }

  .scripts-off { flex: none; display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 16px; padding: 16px 18px;
    background: #b3261e; color: #fff; font-size: 18px; }
  .setup-wrap { flex: 1; overflow: auto; }
  main.behind { display: none; }
  .scripts-off button { background: #fff; color: #b3261e; border: 0; border-radius: 5px; padding: 6px 12px; font-weight: 600; cursor: pointer; }

  :global(body) { margin: 0; background: #fafafa; font-family: system-ui, sans-serif; }
  .shell { display: flex; flex-direction: column; height: 100vh; }
  .engine-header { display: flex; align-items: center; gap: 6px; padding: 6px 10px;
    background: #1e1e2e; color: #cdd6f4; flex: none; }
  .brand { width: 22px; height: 22px; border-radius: 5px; }
  .scopes, .kinds, .tools { display: flex; gap: 4px; align-items: center; }
  .tools { margin-left: 10px; padding-left: 10px; border-left: 1px solid #45475a; }
  .tool { font-size: 12px; color: #a6adc8; }
  .divider { width: 1px; height: 18px; background: #45475a; margin: 0 4px; }
  .sep { flex: 1; }
  .tab { background: transparent; border: 1px solid transparent; color: #cdd6f4;
    padding: 4px 10px; border-radius: 5px; cursor: pointer; font-size: 13px; }
  .tab:hover { background: #313244; }
  .tab.active { background: #89b4fa; color: #1e1e2e; font-weight: 600; }
  .scopes .app { text-transform: capitalize; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .app-ico { width: 18px; height: 18px; border-radius: 4px; object-fit: contain; background: #fff; flex: none; }
  .app-ico-blank { display: inline-flex; align-items: center; justify-content: center; color: #1e1e2e; font-size: 11px; font-weight: 700; }
  .app-picker { position: relative; }
  .app-menu-backdrop { position: fixed; inset: 0; z-index: 49; }
  .app-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 50; background: #1e1e2e; border: 1px solid #45475a;
    border-radius: 8px; padding: 4px; display: grid; grid-template-columns: repeat(3, minmax(170px, 1fr)); gap: 2px;
    max-height: 70vh; overflow-y: auto; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35); }
  .app-item { display: flex; align-items: center; gap: 8px; background: transparent; border: none; color: #cdd6f4;
    padding: 6px 8px; border-radius: 5px; cursor: pointer; font-size: 13px; text-align: left; white-space: nowrap; }
  .app-item:hover { background: #313244; }
  .app-item.on { background: #89b4fa; color: #1e1e2e; font-weight: 600; }
  .app-item.hi { outline: 2px solid #89b4fa; outline-offset: -2px; }
  .app-search { grid-column: 1 / -1; margin: 2px 2px 6px; padding: 7px 10px; border-radius: 6px; border: 1px solid #45475a;
    background: #11111b; color: #cdd6f4; font-size: 14px; outline: none; }
  .app-search:focus { border-color: #89b4fa; }
  .app-none { grid-column: 1 / -1; color: #a6adc8; font-size: 12px; padding: 4px 8px; }
  /* #1002: the screen tabs in a box tinted like the chosen scope's tab, headed with its name */
  .kinds { display: flex; align-items: center; gap: 2px; padding: 2px 4px 2px 8px; border-radius: 7px;
    border: 1px solid #45475a; }
  .kinds.scoped { border-color: #89b4fa; background: rgba(137, 180, 250, 0.14); }
  .kinds-of { color: #89b4fa; font-size: 12px; font-weight: 600; text-transform: capitalize; margin-right: 4px; white-space: nowrap; }
  .tools-of { color: #6c7086; font-size: 11px; margin-right: 2px; }
  .hint { color: #6c7086; font-size: 12px; padding: 4px; }
  main { flex: 1; overflow: auto; }
  .app-frame { border: 0; width: 100%; height: 100%; display: block; }
  .app-frame.in-subtab { height: calc(100% - 44px); }   /* under the Data sub-tab row */
  .app-frame.hidden-frame { display: none; }             /* kept loaded while an engine sub-tab is on screen */
  .subs-sep { width: 1px; background: #ccc; margin: 2px 6px; }
  .data-subs button.panel { font-style: normal; }
  .err { color: #f38ba8; padding: 16px; }
  .data-subs { display: flex; gap: 4px; padding: 10px 16px 0; }
  .data-subs button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
  .data-subs button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; font-weight: 600; }
  .no-dash { padding: 32px; color: #a6adc8; line-height: 1.6; }
  .no-dash strong { color: #cdd6f4; }
  .no-dash .link, .pending-kind .link { background: none; border: 0; color: #1a73e8; cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
  .no-dash .link { color: #89b4fa; }
  .pending-kind { padding: 24px 32px; color: #444; line-height: 1.6; max-width: 760px; }
  .pending-kind h2 { font-size: 18px; margin: 0 0 8px; text-transform: capitalize; }
</style>
