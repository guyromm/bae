<script>
  // Apps screen — scraper git-seeds (NOT data seeds; those live in the Network tab).
  // Three sections:
  //   1. Local apps   — installed scrapers (the `scraper` registry), enable/disable.
  //   2. Remote apps  — git-seeds peers advertise (persisted, offline-visible), with
  //                     Clone / Clone-as-fork / Analyze actions.
  //   3. Relations    — genealogy of a local app vs a remote one, rendered as a mermaid
  //                     gitGraph (the git-seed analogue of the data-seed ids→analyze).
  // Each app is a git repo in the extension DB (the DB is its remote).
  import { query } from '../../db/api.js';
  import { onMount } from 'svelte';
  import mermaid from 'mermaid';
  import {
    getPeerScrapers, enableScraper, disableScraper,
    analyzeGenealogy, cloneScraper, setAutoInstall, getScrapers,
    mergeScraper, resolveMerge, pullPeerBranch,
    setAutoPull, getAutoPull,
    getTrustGroups, setTrustSecret, removeTrustSecret,
  } from '../lib/p2p.js';
  import { installSteps } from '../../shared/person-zip.js';
  import SetupPanel from './SetupPanel.svelte';
  import { readPackage, setupView, appName } from '../../shared/setup-state.js';
  import { downloadExtensionZip, downloadDevEnv, downloadAppRepo, buildSelfUpdateZip } from '../lib/self-package.js';
  import { getHashParam, setHashParam } from '../lib/hashstate.js';

  let apps = $state([]);
  // SUB-TABS (12-20): one section at a time, each loading only its own data.
  const ATABS = [['gallery', 'Apps'], ['installed', 'Installed'], ['access', 'Data access'], ['updates', 'Updates'], ['peers', 'Peers'], ['trust', 'Trust groups']];
  let atab = $state(ATABS.some(([k]) => k === getHashParam('atab')) ? getHashParam('atab') : 'gallery');
  const afor = getHashParam('afor');   // the app that linked here (open-engine): its rows are highlighted
  function setTab(k) { atab = k; setHashParam('atab', k === 'gallery' ? '' : k); }
  // STILL SETTING UP (#37/17/2): on an install made from a package, the setup screen's facts stay here while something is arriving
  // or broken; read only while this page is open and visible.
  let setupRaw = $state(null);
  const setupShown = $derived(setupRaw && (() => { const v = setupView(setupRaw); return v.state !== 'ready' || v.problems.length || v.data?.busy; })());
  onMount(() => {
    let on = true;
    (async () => {
      const want = await readPackage(); if (!want) return;
      const openedAt = Date.now(), ph = want.apps.map(() => '?').join(',');
      for (; on; await new Promise((r) => setTimeout(r, 4000))) {
        if (document.hidden) continue;
        try {
          const rows = (await query(`SELECT id, enabled, user_disabled FROM scraper WHERE id IN (${ph})`, want.apps)).rows;
          const by = new Map(rows.map((x) => [x.id, x]));
          const mine = want.apps.filter((s) => !by.get(s)?.user_disabled);   // one switched off by hand is not missing
          const p2p = await chrome.runtime.sendMessage({ type: 'p2p:setup' });
          const us = want.viewOnly ? null : await chrome.runtime.sendMessage({ type: 'userscripts:state' });
          setupRaw = { apps: mine.map((slug) => ({ slug, name: appName(slug), done: !!by.get(slug)?.enabled })), ready: true, openedAt, now: Date.now(),
            needScripts: !want.viewOnly, scriptsKnown: typeof us?.on === 'boolean', scriptsOff: us?.on === false, noData: want.noData, p2p: p2p?.up ? p2p : null };
        } catch { /* the engine is starting: the next round asks again */ }
      }
    })();
    return () => { on = false; };
  });
  let engineRepo = $state(null);   // the 'engine' repo row (the RUNTIME, not an app)
  // The git sha the RUNNING extension was built from (_meta.running_build_sha, baked in at build
  // time by vite). Compared against the engine repo HEAD to detect a stale install.
  let runningSha = $state('');
  // When this build was made: the baked build stamp (ms), shown next to the running sha (the maintainer 12-16: "why can't
  // i see in apps off the bat what's my current engine's rev?").
  let buildTime = $state('');
  fetch(chrome.runtime.getURL('build-stamp.txt')).then((r) => r.ok ? r.text() : '').then((t) => {
    const ms = Number(String(t).trim()); if (ms > 0) buildTime = new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  }).catch(() => {});
  let showUpdateHelp = $state(false);
  let shareDisabled = $state(false);   // _meta.p2p_share_disabled_apps
  let peerScrapers = $state([]);
  let autoInstall = $state(true);
  let autoPull = $state([]);   // [{ peer_id, slug, enabled, ... }]
  // TRUST GROUPS (shared secrets): every peer holding one of these secrets is trusted peer-wide.
  let trustGroups = $state([]);   // [{ label, room, joined, peers[], secretHint }]
  let tgLabel = $state(''), tgSecret = $state(''), tgMsg = $state('');
  async function loadTrustGroups() { try { trustGroups = (await getTrustGroups())?.groups || []; } catch { trustGroups = []; } }
  async function addTrustGroup() {
    tgMsg = '';
    const r = await setTrustSecret(tgLabel.trim(), tgSecret);
    if (r?.error) { tgMsg = r.error; return; }
    tgLabel = ''; tgSecret = ''; await loadTrustGroups();
  }
  async function dropTrustGroup(label) { await removeTrustSecret(label); await loadTrustGroups(); }
  $effect(() => { if (atab !== 'trust') return; loadTrustGroups(); const t = setInterval(loadTrustGroups, 15000); return () => clearInterval(t); });

  // PENDING UPDATES FROM UNTRUSTED SOURCES (#185 plan section 13, consent model). An untrusted peer's update is
  // downloaded only (refs/remotes/untrusted-*); nothing changes until the user decides here, on the effective delta.
  let updates = $state([]);        // cards from scraper:update-candidates {cards:true}
  let updMsg = $state('');
  let updOpen = $state({});        // ref -> show the file list
  async function updSend(msg) { const r = await chrome.runtime.sendMessage(msg); if (r?.error) throw new Error(r.error); return r?.result ?? r; }
  async function loadUpdates() {
    try { updates = (await updSend({ type: 'scraper:update-candidates', cards: true }))?.candidates || []; } catch (e) { updMsg = e.message; }
  }
  async function applyUpdate(u) {
    updMsg = '';
    try {
      const answers = (u.developers || []).filter((d) => !d.trusted && updTrust[`${u.ref}|${d.id}`]).map((d) => ({ dev: d.id, scope: updTrust[`${u.ref}|${d.id}`] }));
      if (answers.length) { const tr = await updSend({ type: 'scraper:dev-trust-set', slug: u.slug, answers, decided: false }); if (tr?.error) throw new Error(tr.error); }
      const r = await updSend({ type: 'scraper:merge', slug: u.slug, bundle: { scraperId: u.scraperId, head: u.head, objects: [], refs: [] }, peerLabel: u.ref.split('/')[2], message: `Apply update ${u.head.slice(0, 8)} from ${u.ref.split('/')[2]} (user consent)` });
      updMsg = `${u.slug}: ${r?.status}${r?.reason ? ', ' + r.reason : ''}${r?.relation ? ' (' + r.relation + ')' : ''}${r?.conflicts ? ', ' + r.conflicts.length + ' conflict(s): resolve below' : ''}`;
    } catch (e) { updMsg = e.message; }
    await loadUpdates();
  }
  // ENGINE UPDATE HELD FOR DEVELOPER TRUST (#1164/1): a trusted peer's engine whose new commits are not all by developers
  // you trust waits here; Apply trusts whom you picked and moves the engine, Decline stops offering that version.
  let engUpd = $state(null);
  // Who wrote the engine this install has: the same list the app cards show.
  let engineDevs = $state([]);
  async function loadEngineDevs() { try { engineDevs = (await updSend({ type: 'scraper:developers', slug: 'engine' }))?.developers || []; } catch { engineDevs = []; } }
  loadEngineDevs();
  async function loadEngUpd() { try { engUpd = (await updSend({ type: 'scraper:engine-update-pending' }))?.pending || null; } catch (e) { updMsg = e.message; } }
  async function applyEngUpd() {
    updMsg = '';
    try {
      const answers = (engUpd.developers || []).filter((d) => !d.trusted && updTrust[`engine|${d.id}`]).map((d) => ({ dev: d.id, scope: updTrust[`engine|${d.id}`] }));
      const r = await updSend({ type: 'scraper:engine-update-apply', head: engUpd.head, answers });
      updMsg = r?.advanced ? `Engine ${engUpd.head.slice(0, 8)} accepted: it installs with the next engine update.` : `Engine refs written (${(r?.written || []).join(', ') || 'none'}), but it is not a continuation of the installed engine, so the installed engine stays.`;
    } catch (e) { updMsg = e.message; }
    await loadEngUpd();
  }
  async function declineEngUpd() { try { await updSend({ type: 'scraper:engine-update-decline' }); } catch (e) { updMsg = e.message; } await loadEngUpd(); }
  async function keepUpdate(u) { try { await updSend({ type: 'scraper:update-keep', slug: u.slug, sha: u.head }); } catch (e) { updMsg = e.message; } await loadUpdates(); }
  async function purgeUpdate(u) { try { await updSend({ type: 'scraper:update-purge', slug: u.slug, ref: u.ref }); } catch (e) { updMsg = e.message; } await loadUpdates(); }
  const RELATION = { continuation: 'continues what you have', older: 'OLDER than what you have (a rollback)', diverged: 'a different line of changes (diverged)', unrelated: 'UNRELATED history: not a continuation of what you have' };
  // The cards (tree diffs) are built only on the Updates tab; elsewhere only the count, for the tab's badge.
  let updLoading = $state(false);
  let updCount = $state(0);
  async function loadUpdCount() {
    try { updCount = ((await updSend({ type: 'scraper:update-candidates' }))?.candidates || []).length; } catch {}
    await loadEngUpd(); if (engUpd) updCount++;
  }
  $effect(() => {
    if (atab !== 'updates') return;
    updLoading = true; Promise.all([loadUpdates(), loadEngUpd()]).finally(() => { updLoading = false; });
    const t = setInterval(() => { loadUpdates(); loadEngUpd(); }, 120000); return () => clearInterval(t);
  });
  onMount(() => { loadUpdCount(); });
  let error = $state('');
  let loading = $state(true);
  let busy = $state('');               // slug currently acting on
  let analysis = $state(null);         // { relation, base, ours, theirs, commits, ... }
  let analyzingFor = $state(null);     // { peerId, slug, localSlug }
  let diagramSvg = $state('');
  let merging = $state(false);
  let conflicts = $state(null);        // [{ path, base, ours, theirs }] when diverged-with-conflicts
  let conflictBundle = $state(null);   // the peer bundle to finalize against
  let resolutions = $state({});        // path → 'ours' | 'theirs'
  let mergeMsg = $state('');           // status line after a merge
  let zipping = $state('');            // self-download progress label

  // The banner's button: the NEWER build (received with the engine over P2P), never the running one (#37/11).
  // Chrome blocks links to its own pages, so these are buttons. The list page takes the dropped .zip; ?id= is this
  // extension's own page, with its "Allow User Scripts" switch.
  const openExtensions = (own = false) => chrome.tabs.create({ url: own ? 'chrome://extensions/?id=' + chrome.runtime.id : 'chrome://extensions/' });
  let extCopied = $state(false);
  async function copyExtensionsUrl() {
    try { await navigator.clipboard.writeText('chrome://extensions'); extCopied = true; setTimeout(() => (extCopied = false), 1500); }
    catch (e) { error = `could not copy: ${e.message}`; }
  }
  async function doDownloadUpdate() {
    zipping = 'packaging the new version…'; error = '';
    try {
      const r = await buildSelfUpdateZip();
      if (r.none) {
        zipping = r.exact ? 'You already have the newest version that has reached this computer.'
          : `Version ${String(r.wanted).slice(0, 7)} exists, but its files have not arrived yet. Keep Chrome open and online, and try again in a few minutes.`;
        return;
      }
      showUpdateHelp = true;
      zipping = `Saved ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB) to your Downloads. Now follow the steps below; your data stays.`
        + (r.exact ? '' : ` (An even newer version, ${String(r.wanted).slice(0, 7)}, is still on its way.)`);
    } catch (e) {
      zipping = '';
      if (/no published build/.test(e.message)) zipping = 'No newer version has reached this computer yet. Keep Chrome open and online, and try again in a few minutes.';
      else error = e.message;
    }
  }
  async function doDownloadSelf() {
    zipping = 'packaging…'; error = '';
    try {
      const r = await downloadExtensionZip(({ done, total }) => { zipping = `packaging ${done}/${total}…`; });
      const auto = r.bootstrapWarning ? '' : ' — will auto-pull this peer\'s enabled apps on first run';
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB, ${r.fileCount} files)${auto}`;
      if (r.skipped?.length) {
        error = `WARNING: ${r.skipped.length} file(s) could not be read and were skipped (zip may be incomplete): ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? '…' : ''}. A rebuild (./build.sh) refreshes files.json.`;
      }
      if (r.bootstrapWarning) {
        error = `NOTE: ${r.bootstrapWarning}`;
      }
    } catch (e) { error = e.message; zipping = ''; }
  }

  // CONSUMER ZIP BUILDER (board #37 gap 1, #5006). Choose what a zip hands its recipient: which apps, which tables'
  // data, and whether it may carry this install's trust-group secrets (a CREDENTIAL: off by default, and never needed
  // for a zip that leaves your own machines; the recipient trusts this peer by its display name without it). The
  // zip carries no data itself: the recipient pulls the chosen apps and downloads the chosen tables over P2P.
  // The panel's open state is a URL key (zipb=1), so a refresh lands back on it.
  // APP GALLERY (#37/10, the maintainer 12-15: "descriptions and logos for all apps ... a gallery-like experience of
  // selecting which ones to install"). Each app's manifest `gallery` block + its site logo, read from the installed tree
  // (scraper:gallery). Category filter and the open card are URL keys (gcat, gapp), so a refresh returns to them.
  let gallery = $state([]);
  let gCat = $state(getHashParam('gcat') || '');
  let galleryLoading = $state(false);
  $effect(() => { if (atab === 'gallery') { galleryLoading = true; loadGallery().finally(() => { galleryLoading = false; }); } });
  async function loadGallery() {
    try { const r = await chrome.runtime.sendMessage({ type: 'scraper:gallery' }); if (Array.isArray(r?.apps)) gallery = r.apps; } catch { /* keep the last */ }
  }
  const gName = (g) => g.gallery?.name || g.name || g.slug;
  const gCategory = (g) => g.gallery?.category || 'Other';
  const gCategories = $derived([...new Set(gallery.map(gCategory))].sort());
  const gShown = $derived(gallery.filter((g) => !gCat || gCategory(g) === gCat)
    .sort((a, b) => (b.enabled - a.enabled) || gName(a).localeCompare(gName(b))));
  function gSetCat(c) { gCat = gCat === c ? '' : c; setHashParam('gcat', gCat); }
  // Install an offered app from the first peer that offers it (same path as the Remote table's Clone, keeping the
  // repo identity and the app's own name). It lands disabled; the card then shows its logo and an Enable button.
  async function gInstall(g) {
    busy = 'g:' + g.slug; error = '';
    try {
      let r = null;
      for (const pid of g.peerIds || []) { r = await cloneScraper(pid, g.slug, g.slug, false); if (!r?.error) break; }
      if (!r) throw new Error('no peer offers ' + g.slug + ' right now');
      if (r.error) throw new Error(r.error);
      await refresh(); await loadGallery();
    } catch (e) { error = e.message; } finally { busy = ''; }
  }
  const G_DOMS_SHOWN = 2;
  let gDomsOpen = $state({});
  // CLICKING A CARD OPENS THE APP (the maintainer 12-16: "clicking an app expands it to take two grid cells. what for? ...
  // take us to the app's dashboard"): its Overview screen, the same place the navbar's app tab leads. An app that is off
  // has no screens in the navbar yet, so its card only says so; the full description is the card's tooltip.
  function gOpenApp(g) {
    if (g.offered || !g.enabled) return;
    location.hash = '#/?scope=' + encodeURIComponent(g.slug) + '&tab=overview';
  }
  function gTileColor(slug) { let h = 0; for (const ch of slug) h = (h * 31 + ch.charCodeAt(0)) % 360; return `hsl(${h} 55% 45%)`; }

  let zbOpen = $state(getHashParam('zipb') === '1');
  let zbByApp = $state([]);       // [{ app, tables[] }] from snap:tables
  let zbApps = $state({});        // slug -> chosen
  let zbTables = $state({});      // table -> chosen
  let zbTrust = $state(false);    // include trust-group secrets (credential)
  let zbLogs = $state(true);      // log readers' PUBLIC keys only; no secret
  let zbPerson = $state('');      // who the zip is for: file name + the name of its share on this page
  let zbDevs = $state([]);        // [{ id, label, on }]: developers trusted here for every app
  let zbPrivate = $state([]);     // private apps: their data never travels over P2P
  let zbMade = $state(null);      // { name, person, steps } of the last zip
  let zbCollect = $state(false);  // scope.collect: a scoped consumer browses only unless this is set
  async function zbLoad() {
    try {
      const st = await chrome.runtime.sendMessage({ type: 'snap:tables' });
      zbByApp = (st?.byApp || []).map((g) => ({ app: g.app, tables: [...(g.tables || [])].sort() }));
    } catch { zbByApp = []; }
    const a = {}, t = {};
    for (const x of apps) a[x.id] = !!x.enabled;            // default: the apps enabled here
    for (const g of zbByApp) for (const tb of g.tables) t[tb] = true;
    zbApps = a; zbTables = t;
    try { zbPrivate = ((await chrome.runtime.sendMessage({ type: 'db:query', sql: `SELECT app FROM app_private`, params: [] }))?.rows || []).map((x) => x.app); } catch { zbPrivate = []; }
    try {   // the trust list itself: an install that never received the engine's code has no commit history to read names from
      const r = await chrome.runtime.sendMessage({ type: 'db:query', sql: `SELECT dev FROM dev_trust WHERE app = '*' AND dev LIKE 'gh:%' ORDER BY dev`, params: [] });
      if (r?.error) throw new Error(r.error);
      zbDevs = (r?.rows || []).map((x) => ({ id: x.dev, label: x.dev.slice(3), on: true }));
    } catch (e) { zbDevs = []; error = `trusted developers could not be read: ${e.message}`; }
  }
  async function zbToggle() {
    zbOpen = !zbOpen;
    setHashParam('zipb', zbOpen ? '1' : '');
    if (zbOpen) await zbLoad();
  }
  const zbAppTables = (slug) => zbByApp.find((g) => g.app === slug)?.tables || [];
  // ALL / NONE (the maintainer 12-15, #37/7: "i want to create a consumer zip with only facebook enabled ... i have to click through
  // all this"). Apps: tick or clear every app at once. Tables: per app, tick or clear all of its tables.
  function zbSetAllApps(on) { const a = {}; for (const x of apps) a[x.id] = on; zbApps = a; }
  function zbSetAppTables(slug, on) { const t = { ...zbTables }; for (const tb of zbAppTables(slug)) t[tb] = on; zbTables = t; }
  const zbChosenApps = () => apps.filter((a) => zbApps[a.id]).map((a) => a.id);
  // Only tables of chosen apps, and only the ticked ones; always explicit, so an unticked table is never downloaded.
  const zbChosenTables = () => zbChosenApps().flatMap((slug) => zbAppTables(slug).filter((t) => zbTables[t]));
  async function doDownloadScoped() {
    const scope = { apps: zbChosenApps(), tables: zbChosenTables(), trustGroups: zbTrust === true, logShare: zbLogs, collect: zbCollect === true,
      person: zbPerson.trim() || undefined, trustedDevelopers: zbDevs.filter((d) => d.on).map((d) => d.id) };
    zbMade = null;
    if (!zbPerson.trim()) { error = 'Write who the zip is for: each person gets their own.'; return; }
    if (!scope.apps.length) { error = 'Choose at least one app for the zip.'; return; }
    zipping = 'packaging…'; error = '';
    try {
      const r = await downloadExtensionZip(({ done, total }) => { zipping = `packaging ${done}/${total}…`; }, { scope });
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB): ${scope.apps.length} app(s), ${scope.tables.length} table(s)`
        + (scope.trustGroups ? ', WITH trust-group secrets (treat the file as a credential)' : `; only for ${scope.person}: it holds their share secret`);
      if (r.skipped?.length) error = `WARNING: ${r.skipped.length} file(s) could not be read and were skipped (zip may be incomplete): ${r.skipped.slice(0, 5).join(', ')}${r.skipped.length > 5 ? '…' : ''}. A rebuild (./build.sh) refreshes files.json.`;
      if (r.bootstrapWarning) error = `NOTE: ${r.bootstrapWarning}`;
      zbMade = { name: r.name, person: scope.person, steps: installSteps(r.name, { collect: scope.collect }) };
    } catch (e) { error = e.message; zipping = ''; }
  }
  let zbCopied = $state(false);
  async function zbCopySteps() {
    try { await navigator.clipboard.writeText(zbMade.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')); zbCopied = true; setTimeout(() => { zbCopied = false; }, 2000); }
    catch (e) { error = `could not copy: ${e.message}`; }
  }

  async function doDownloadDevEnv() {
    zipping = 'packaging dev env…'; error = '';
    try {
      const r = await downloadDevEnv(({ done, total, file }) => { zipping = `dev env ${done}/${total}… ${file || ''}`; });
      const apps = r.bundledApps?.length ? ` + apps: ${r.bundledApps.join(', ')}` : '';
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB)${apps} — unzip, then: git checkout -f HEAD`;
    } catch (e) { error = e.message; zipping = ''; }
  }

  async function doDownloadApp(slug) {
    busy = slug; error = '';
    try {
      const r = await downloadAppRepo(slug);
      zipping = `downloaded ${r.name} (${(r.bytes / 1e6).toFixed(2)} MB, ${r.fileCount} files) — unzip, it's a git repo`;
    } catch (e) { error = `download ${slug}: ${e.message}`; }
    finally { busy = ''; }
  }

  async function refresh() {
    error = '';
    try {
      const allRepos = (await query(`
        SELECT s.id, s.name, s.description, s.scraper_id, s.table_prefix,
               s.installed_sha, s.enabled, s.source_kind, s.source_ref,
               (s.installed_sha IS NOT NULL) AS has_code
        FROM scraper s ORDER BY s.id
      `)).rows;
      // 'engine' is the RUNTIME's own repo (autoupdate/genealogy), NOT an installable app —
      // it must NEVER show enable/disable/collect controls. Split it out of the app list.
      apps = allRepos.filter(r => r.id !== 'engine');
      engineRepo = allRepos.find(r => r.id === 'engine') || null;
      try {
        const rs = await query(`SELECT value FROM _meta WHERE key = 'running_build_sha'`);
        runningSha = rs?.rows?.[0]?.value || '';
      } catch { runningSha = ''; }
      try {
        const sd = await query(`SELECT value FROM _meta WHERE key = 'p2p_share_disabled_apps'`);
        shareDisabled = String(sd?.rows?.[0]?.value ?? '0') === '1';
      } catch { shareDisabled = false; }
      try {
        const ps = await getPeerScrapers();
        peerScrapers = ps?.peerScrapers || [];
        const gs = await getScrapers();
        if (gs?.autoInstall) autoInstall = !!gs.autoInstall.enabled;
        const ap = await getAutoPull();
        autoPull = ap?.rows || [];
      } catch { /* P2P offline — local apps still show */ }
    } catch (e) {
      error = e.message;
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict', gitGraph: { showCommitLabel: true } });
    refresh().then(() => { if (zbOpen) zbLoad(); loadAccess(); });   // panel restored from the URL (zipb=1) needs the app list first
  });

  const short = (sha) => (sha ? String(sha).slice(0, 10) : '—');
  const installedSlugs = $derived(new Set(apps.map(a => a.id)));
  const localByScraperId = $derived.by(() => {
    const m = new Map();
    for (const a of apps) if (!m.has(a.scraper_id)) m.set(a.scraper_id, a.id);
    return m;
  });

  // DATA ACCESS BETWEEN APPS (#1158/1, src/db/app-guard.js). Private apps' tables are readable only by themselves and by
  // the apps approved here; an app asks in its manifest ("access": {"reads": [...]}) and waits for the user's decision.
  let access = $state({ rows: [], private: [] });
  let accessMsg = $state('');
  const accessPending = $derived(access.rows.filter((r) => r.status === 'pending').length);
  async function loadAccess() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'scraper:access-list' });
      if (r?.error) throw new Error(r.error);
      access = { rows: r?.rows || [], private: r?.private || [] };
    } catch (e) { accessMsg = `access requests: ${e.message}`; }
  }
  async function setAccess(row, status) {
    accessMsg = '';
    try {
      const r = await chrome.runtime.sendMessage({ type: 'scraper:access-set', app: row.app, target: row.target, status, who: 'ui' });
      if (r?.error) throw new Error(r.error);
      accessMsg = `${row.app} reading ${row.target}: ${status}`;
    } catch (e) { accessMsg = e.message; }
    await loadAccess();
  }

  // FIRST ENABLE ASKS ABOUT THE DEVELOPERS (#1164, the maintainer 12-20). Whom to trust (this app, or everything from
  // them), and what the app shares over P2P, table by table. An app already decided (or in use before this) just enables.
  let trustAsk = $state(null);   // { slug, developers, sharing, choice: { devId: 'none'|'trust' } }
  async function enableWithTrust(slug) {
    busy = slug; error = '';
    try {
      const info = await chrome.runtime.sendMessage({ type: 'scraper:developers', slug });
      if (info?.error) throw new Error(info.error);
      if (info?.trustDecided) { busy = ''; await doEnable(slug, true); return; }
      trustAsk = { slug, developers: info?.developers || [], sharing: info?.sharing || null,
                   choice: Object.fromEntries((info?.developers || []).map((d) => [d.id, d.trusted ? 'trust' : 'none'])) };
    } catch (e) { error = e.message; } finally { busy = ''; }
  }
  async function answerTrust(enable) {
    const a = trustAsk; trustAsk = null;
    if (!a || !enable) return;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'scraper:dev-trust-set', slug: a.slug, answers: a.developers.map((d) => ({ dev: d.id, scope: a.choice[d.id] || 'none' })).filter((x) => x.scope === 'trust' || a.developers.find((d) => d.id === x.dev)?.trusted) });
      if (r?.error) throw new Error(r.error);
      await doEnable(a.slug, true);
    } catch (e) { error = e.message; }
    await loadGallery();
  }
  async function toggleApp(slug, enabled) { if (enabled) await doEnable(slug, false); else await enableWithTrust(slug); }
  let updTrust = $state({});   // `${ref}|${devId}` -> 'trust' (trust given while applying an update)

  async function doEnable(slug, on) {
    busy = slug;
    try { await (on ? enableScraper(slug) : disableScraper(slug)); await refresh(); }
    catch (e) { error = e.message; } finally { busy = ''; }
  }

  async function doClone(ps, fork) {
    const def = fork ? `${ps.slug}fork` : `${ps.slug}`;
    const asSlug = prompt(`Clone peer '${ps.slug}' as${fork ? ' a FORK (new repo identity)' : ''} — local name:`, def);
    if (!asSlug) return;
    busy = ps.peer_id + ps.slug;
    try {
      const r = await cloneScraper(ps.peer_id, ps.slug, asSlug, fork);
      if (r?.error) throw new Error(r.error);
      await refresh();
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  async function doPull(ps) {
    // Pull the peer's repo into our local install of the same repo as a tracking branch.
    busy = ps.peer_id + ps.slug;
    error = ''; mergeMsg = '';
    try {
      const localSlug = localByScraperId.get(ps.scraper_id);
      if (!localSlug) { error = `no local install of repo '${ps.scraper_id}' — Clone it first`; return; }
      const r = await pullPeerBranch(ps.peer_id, ps.slug, localSlug, ps.display_name || ps.peer_id.slice(0, 8));
      if (r?.error) throw new Error(r.error);
      mergeMsg = `pulled → ${r.ref} @${String(r.head).slice(0, 10)} (${r.objImported} new objects). Now local: git fetch / merge / analyze against it.`;
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  // Auto-pull whitelist helpers + toggles.
  // Match a whitelist row to a peer by peer_id OR peer_label==displayName — the SAME dual key
  // the pull logic uses (isPeerWideWhitelisted matches by label across peerId rotation). A
  // bootstrap row (from a downloaded consumer zip) is keyed by the generator's stable
  // displayName with a SYNTHETIC peer_id ('bootstrap:<label>'), so a peer_id-only match would
  // render the toggle OFF even though auto-pull is active — the exact "auto pull still disabled"
  // symptom. Resolve the peer's displayName from its scraper rows so we can label-match.
  const peerLabelOf = (peerId) => {
    const ps = peerScrapers.find(p => p.peer_id === peerId);
    return ps?.display_name || null;
  };
  const rowMatchesPeer = (r, peerId) => {
    if (r.peer_id === peerId) return true;
    const label = peerLabelOf(peerId);
    return !!(label && r.peer_label && r.peer_label === label);
  };
  const apOn = (peerId, slug) => autoPull.some(r => rowMatchesPeer(r, peerId) && r.slug === slug && r.enabled);
  const peerWideOn = (peerId) => apOn(peerId, '*');
  // Peer-wide ("all") is ONE grant per peer, not per repo — so its checkbox must render
  // once per peer, not on every peer-repo row. Mark the FIRST row of each peer.
  let firstRowForPeer = $derived.by(() => {
    const seen = new Set(), first = new Set();
    peerScrapers.forEach((ps, i) => { if (!seen.has(ps.peer_id)) { seen.add(ps.peer_id); first.add(i); } });
    return first;
  });
  async function toggleAutoPull(peerId, slug) {
    const now = apOn(peerId, slug);
    try { await setAutoPull(peerId, slug, !now); autoPull = (await getAutoPull())?.rows || []; }
    catch (e) { error = e.message; }
  }

  async function doAnalyze(ps) {
    busy = ps.peer_id + ps.slug;
    error = ''; analysis = null; diagramSvg = '';
    try {
      const localSlug = localByScraperId.get(ps.scraper_id) || null;
      const res = await analyzeGenealogy(ps.peer_id, ps.slug, localSlug);
      if (res?.error) throw new Error(res.error);
      analysis = res.analysis;
      analyzingFor = { peerId: ps.peer_id, slug: ps.slug, localSlug: res.localSlug };
      conflicts = null; conflictBundle = null; resolutions = {}; mergeMsg = '';
      await renderGenealogy();
    } catch (e) { error = e.message; } finally { busy = ''; }
  }

  // The merge action — context-aware on the analyzed relation. behind → fast-forward,
  // diverged → 3-way merge (may surface conflicts). same/ahead → nothing to pull.
  async function doMerge() {
    if (!analyzingFor || !analysis) return;
    const localApp = apps.find(a => a.id === analyzingFor.localSlug);
    if (localApp?.enabled) {
      if (!confirm(`'${analyzingFor.localSlug}' is ENABLED (running). Merging changes its live code/schema and re-instantiates it. Continue?`)) return;
    }
    merging = true; error = ''; mergeMsg = ''; conflicts = null;
    try {
      const r = await mergeScraper(analyzingFor.peerId, analyzingFor.slug, analyzingFor.localSlug);
      if (r?.error) throw new Error(r.error);
      if (r.status === 'conflicts') {
        conflicts = r.conflicts; conflictBundle = r.bundle;
        resolutions = Object.fromEntries(r.conflicts.map(c => [c.path, 'ours']));  // default keep-ours
        mergeMsg = `${r.conflicts.length} conflict(s) — resolve below`;
      } else if (r.status === 'refused') {
        mergeMsg = `refused: ${r.reason}`;
      } else {
        mergeMsg = r.status === 'noop' ? `nothing to merge (${r.relation})` : `${r.status} → ${String(r.head).slice(0,10)}`;
        await reanalyze();
      }
    } catch (e) { error = e.message; } finally { merging = false; }
  }

  async function completeMerge() {
    if (!conflicts || !conflictBundle) return;
    merging = true; error = '';
    try {
      const r = await resolveMerge(analyzingFor.localSlug, conflictBundle, resolutions);
      if (r?.error) throw new Error(r.error);
      mergeMsg = `merged (resolved ${r.resolved ?? conflicts.length}) → ${String(r.head).slice(0,10)}`;
      conflicts = null; conflictBundle = null; resolutions = {};
      await reanalyze();
    } catch (e) { error = e.message; } finally { merging = false; }
  }

  // Re-run analyze against the same peer after a merge (relation should become 'same'/'ahead').
  async function reanalyze() {
    const ps = peerScrapers.find(p => p.peer_id === analyzingFor.peerId && p.slug === analyzingFor.slug);
    await refresh();
    if (ps) await doAnalyze(ps);
  }

  const canMerge = $derived(analysis && (analysis.relation === 'behind' || analysis.relation === 'diverged'));
  const mergeVerb = $derived(analysis?.relation === 'behind' ? 'Fast-forward to peer' : 'Merge peer → local');

  // Build mermaid gitGraph syntax from the analysis. gitGraph models a linear timeline
  // with branches/merges, so we lay it out as: common base lineage on `main`, then a
  // `theirs` branch for their-only commits, returning to main for our-only commits.
  // Build mermaid gitGraph from the real parent topology (a.parents), not a flat list —
  // our histories contain merge commits (a diamond off the common base), and flattening
  // them reads as a misleading straight line. We render the set of commits at/after the
  // merge-base in commit-time order: each commit's FIRST parent continues its lane;
  // a SECOND parent makes it a merge. Commits the peer also has sit on `main`; commits
  // only we (or only they) have go on an `ours`/`theirs` branch.
  function buildGitGraph(a) {
    if (!a) return '';
    const C = a.commits || {}, P = a.parents || {};
    const lbl = (sha) => {
      const s = (C[sha]?.subject || '').replace(/["\n]/g, ' ').trim().slice(0, 26);
      return `${sha.slice(0, 7)}${s ? ' ' + s : ''}`;
    };
    // Display set = base + everything reachable-forward we care about (ours ∪ theirs ∪ base).
    const display = new Set([...(a.ours || []), ...(a.theirs || [])]);
    if (a.base) display.add(a.base);
    // Topological order (parents before children), tie-broken by commit time.
    const indeg = new Map(), kids = new Map();
    for (const sha of display) { indeg.set(sha, 0); kids.set(sha, []); }
    for (const sha of display) for (const p of (P[sha] || [])) if (display.has(p)) {
      indeg.set(sha, indeg.get(sha) + 1); kids.get(p).push(sha);
    }
    const ready = [...display].filter(s => indeg.get(s) === 0).sort((x, y) => (C[x]?.time || 0) - (C[y]?.time || 0));
    const order = [];
    while (ready.length) {
      ready.sort((x, y) => (C[x]?.time || 0) - (C[y]?.time || 0));
      const sha = ready.shift(); order.push(sha);
      for (const k of kids.get(sha)) { indeg.set(k, indeg.get(k) - 1); if (indeg.get(k) === 0) ready.push(k); }
    }
    if (!order.length) return '';

    // Lane assignment: base + commits we share with peer → 'main'; our-only → 'ours';
    // their-only → 'theirs'. gitGraph needs an explicit branch before committing on it.
    const ourSet = new Set(a.ours || []), theirSet = new Set(a.theirs || []);
    const laneOf = (sha) => sha === a.base ? 'main'
      : (ourSet.has(sha) && !theirSet.has(sha)) ? 'ours'
      : (theirSet.has(sha) && !ourSet.has(sha)) ? 'theirs' : 'main';

    const lines = ['gitGraph'];
    const branched = new Set(['main']);
    let cur = 'main';
    const checkout = (lane) => { if (cur !== lane) { lines.push(`  checkout ${lane}`); cur = lane; } };
    // New side-branches (ours/theirs) must fork from `main` (the base lineage), not from
    // whatever lane is current — else gitGraph roots them off the wrong commit.
    const ensureBranch = (lane) => {
      if (branched.has(lane)) return;
      if (lane !== 'main') checkout('main');
      lines.push(`  branch ${lane}`); branched.add(lane); cur = lane;
    };

    const headSha = a.ourHead;
    for (const sha of order) {
      const lane = laneOf(sha);
      const parents = (P[sha] || []).filter(p => display.has(p));
      const parentLanes = new Set(parents.map(laneOf));
      // Only draw a real gitGraph merge when the commit joins TWO DIFFERENT lanes
      // (ours↔theirs) — that's the cross-history merge the genealogy cares about. A
      // merge whose parents are on the same lane (e.g. our own internal merge) is just
      // shown as a normal commit; its internal diamond isn't part of the relation.
      const tag = sha === a.base ? ' tag: "base"' : (sha === headSha ? ' tag: "HEAD"' : '');
      if (parents.length >= 2 && parentLanes.size >= 2 && parentLanes.has(lane)) {
        ensureBranch(lane); checkout(lane);
        const otherLane = [...parentLanes].find(l => l !== lane);
        lines.push(`  merge ${otherLane} id: "${lbl(sha)}"${tag}`);
      } else {
        ensureBranch(lane); checkout(lane);
        lines.push(`  commit id: "${lbl(sha)}"${tag}`);
      }
    }
    return lines.join('\n');
  }

  async function renderGenealogy() {
    const src = buildGitGraph(analysis);
    if (!src) { diagramSvg = ''; return; }
    try {
      const { svg } = await mermaid.render('genealogy-' + Date.now(), src);
      diagramSvg = svg;
    } catch (e) { diagramSvg = ''; error = 'diagram render failed: ' + e.message; }
  }

  // SHARE DISABLED APPS' CODE WITH PEERS. Widens the P2P engine catalog (code repos only — never
  // data; that rides on the per-app data rooms, which this does not touch) so an app you hold but do
  // not run can still be seeded onward. Without it the app graph depends on who happens to be
  // collecting right now, and a fresh consumer can never receive an app nobody is running.
  // Received apps always arrive DISABLED, so this shares the ability to install, never to collect.
  async function toggleShareDisabled() {
    const next = shareDisabled ? '0' : '1';
    try {
      await query(`INSERT INTO _meta (key, value) VALUES ('p2p_share_disabled_apps', '${next}')
                   ON CONFLICT (key) DO UPDATE SET value = '${next}'`);
      shareDisabled = next === '1';
    } catch (e) { error = e.message; }
  }

  async function toggleAutoInstall() {
    try { const r = await setAutoInstall(!autoInstall); autoInstall = !!r?.config?.enabled; }
    catch (e) { error = e.message; }
  }

  // IS THE INSTALLED EXTENSION OUT OF DATE? Compare the sha the running code was BUILT from against
  // the engine repo's HEAD in this DB. A browser extension cannot update itself under MV3, so when
  // these differ the user MUST re-install by hand — and nothing else in the UI would tell them.
  // Deliberately conservative: only claim staleness when BOTH shas are known and differ. An unknown
  // running sha (a build made outside a git checkout) shows nothing rather than a false alarm.
  // installed_sha, NOT `head`: the scraper table has no head column (refs live in
  // scraper_git_ref). Reading a non-existent field yields undefined, which would silently
  // make engineStale ALWAYS false — a banner that can never fire is worse than none.
  const engineHead = $derived((engineRepo?.installed_sha || '').slice(0, 40));
  // NEVER OFFER A DOWNGRADE (12-16): after a reinstall from a newer zip, the store still holds the older engine it pulled
  // before ("Running 08e6ee3 · available 1c505c1"). The available engine counts as newer only when it was committed after
  // the running build was made (its stamp); unknown commit time = not offered.
  let engineHeadMs = $state(null);
  let buildStampMs = $state(null);
  let headBuildStamp = $state(null);   // Build-Stamp of the available engine's published build (same as ours = same extension)
  fetch(chrome.runtime.getURL('build-stamp.txt')).then((r) => r.ok ? r.text() : '').then((t) => { const n = Number(String(t).trim()); if (n > 0) buildStampMs = n; }).catch(() => {});
  $effect(() => {
    const h = engineHead;
    if (!h) { engineHeadMs = null; return; }
    chrome.runtime.sendMessage({ type: 'scraper:commit-time', sha: h }).then((r) => { engineHeadMs = r?.ms ?? null; headBuildStamp = r?.buildStamp ?? null; }).catch(() => { engineHeadMs = null; headBuildStamp = null; });
  });
  const engineStale = $derived(
    !!runningSha && runningSha !== 'unknown' && !!engineHead && !runningSha.startsWith(engineHead.slice(0, 12))
      && !engineHead.startsWith(runningSha.slice(0, 12))
      && engineHeadMs != null && buildStampMs != null && engineHeadMs > buildStampMs
      && !(headBuildStamp != null && headBuildStamp === buildStampMs)
  );

  const relLabel = { same: 'identical', ahead: 'we are ahead', behind: 'we are behind (clone/ff)', diverged: 'diverged', unrelated: 'unrelated' };
</script>

{#snippet devList(devs, what)}
  <div class="g-devs">by {#each devs as d, i (d.id)}{i ? ', ' : ''}{#if d.verified}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener" title="Verified: {d.signed} of {d.commits} commit(s) signed with a key the GitHub account {d.github} publishes">{d.label} ✓</a>{:else}<b class="unv" title="UNVERIFIED: {d.id.startsWith('key:') ? 'signed with a key no known GitHub account publishes' : d.bad ? 'a signature that does not verify' : 'unsigned commits'}. {d.commits} commit(s) · {d.emails.join(', ')}">{d.label}</b>{/if}{#if !d.trusted}<span class="untr" title="Not trusted for {what}: its P2P updates wait for you"> (not trusted)</span>{/if}{/each}</div>
{/snippet}

<div class="apps">
  {#if setupShown}<SetupPanel raw={setupRaw} compact onOpenSetting={() => chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id })} />{/if}
  <div class="header">
    <h2>Apps <span class="sub">scraper git-seeds — local & peer repos</span></h2>
    <div class="engine-rev" title="The engine (this extension) this install runs, and the newest engine it has received from peers">
      Engine <code>{runningSha ? runningSha.slice(0, 7) : 'unknown'}</code>{#if buildTime} · built {buildTime}{/if}
      {#if engineStale}<span class="er-new">· newer available: <code>{engineHead.slice(0, 7)}</code></span>{:else if engineHead}<span class="er-ok">· up to date</span>{/if}
      {#if engineDevs.length}{@render devList(engineDevs, 'the engine')}{/if}
    </div>
    <div class="actions">
      <button onclick={doDownloadUpdate} disabled={!!zipping && zipping.startsWith('packaging')} title="The newest version of Bae that has reached this computer, with this install's own settings. Made here; nothing is sent.">⬇ Get the update zip</button>
      <label class="ai"><input type="checkbox" checked={autoInstall} onchange={toggleAutoInstall} /> auto-install peer apps (disabled)</label>
      <label class="ai" title="Advertise app CODE to peers even for apps you have not enabled, so they can be seeded onward. Never shares collected data — that rides on the per-app data rooms, which this does not affect. Apps always arrive disabled at the other end."><input type="checkbox" checked={shareDisabled} onchange={toggleShareDisabled} /> seed disabled apps to peers</label>
      <button onclick={doDownloadSelf} disabled={!!zipping && zipping.startsWith('packaging')} title="The version running here, for another person — not an update for this computer. Unzip + Load unpacked. The consumer install. Carries no trust-group secrets.">⬇ Zip for someone else</button>
      <button onclick={zbToggle} class:on={zbOpen} title="Choose the apps, tables and secrets a consumer zip hands its recipient">⚙ Build a consumer zip…</button>
      <button onclick={doDownloadDevEnv} disabled={!!zipping && zipping.startsWith('dev env')} title="Full engine dev env: a git repo with history + tools + tmux.sh. unzip → git checkout -f HEAD → npm install → ./build.sh">⬇ Dev env (.zip)</button>
      {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
      <button onclick={refresh}>Refresh</button>
    </div>
  </div>

  {#if zbOpen}
    <div class="zipb">
      <h3>Build a consumer zip</h3>
      <p class="zb-sub">One zip for one person: it names the chosen apps, which Bae fetches from this computer after installing, and only the
        chosen tables are downloaded. This computer has to be on, with Chrome open, until they are in. None of this install's own settings or data are in it. The file holds that person's own share secret, so
        send it only to them.</p>
      <label class="zb-person">For <input type="text" bind:value={zbPerson} placeholder="name of the person" maxlength="40" /></label>
      <div class="zb-bulk">
        <button type="button" onclick={() => zbSetAllApps(true)}>All apps</button>
        <button type="button" onclick={() => zbSetAllApps(false)}>No apps</button>
        <span class="zb-dim">{zbChosenApps().length} of {apps.length} apps chosen</span>
      </div>
      {#each apps as a (a.id)}
        <div class="zb-app">
          <label><input type="checkbox" bind:checked={zbApps[a.id]} /> <strong>{a.name || a.id}</strong>
            {#if !a.enabled}<span class="zb-dim">(disabled here)</span>{/if}</label>
          {#if zbApps[a.id] && zbAppTables(a.id).length}
            <div class="zb-tables">
              <span class="zb-bulk-t">tables: <button type="button" class="zb-link" onclick={() => zbSetAppTables(a.id, true)}>all</button> · <button type="button" class="zb-link" onclick={() => zbSetAppTables(a.id, false)}>none</button></span>
              {#each zbAppTables(a.id) as t (t)}
                <label><input type="checkbox" bind:checked={zbTables[t]} /> <code>{t}</code></label>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
      <div class="zb-opts">
        {#each zbDevs as d (d.id)}
          <label title="Signed updates by this developer, for Bae and its apps, install there without asking"><input type="checkbox" bind:checked={d.on} /> updates by <strong>{d.label}</strong> install by themselves</label>
        {/each}
        {#if !zbDevs.some((d) => d.on)}<div class="zb-warn-box">No trusted developer: updates will not install by themselves there.</div>{/if}
        <label title="Readers' PUBLIC keys only: the recipient can share its logs with this install's log readers. Carries no secret."><input type="checkbox" bind:checked={zbLogs} /> let the recipient share its logs with this install's log readers</label>
        <label title="Off: the recipient only browses the data it downloads, and the apps' capture targets are not seeded. On: it collects with the apps' own config, like this install."><input type="checkbox" bind:checked={zbCollect} /> the recipient collects too (seeds the apps' capture targets)</label>
        {#if !zbCollect && zbChosenApps().some((x) => zbPrivate.includes(x))}
          <div class="zb-warn-box">{zbChosenApps().filter((x) => zbPrivate.includes(x)).join(', ')}: private, no data comes over P2P. Without
            "the recipient collects too" it stays empty there.</div>
        {/if}
        <label class="zb-warn"><input type="checkbox" bind:checked={zbTrust} /> include this install's trust-group secrets</label>
        {#if zbTrust}
          <div class="zb-warn-box">A trust-group secret is a CREDENTIAL: whoever holds the zip joins your trust groups and is
            trusted with every app and table by every member. Only for another install of your own; never for a zip that
            leaves your machines.</div>
        {/if}
      </div>
      <button onclick={doDownloadScoped} disabled={!!zipping && zipping.startsWith('packaging')}>⬇ Download this zip</button>
      {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
      {#if zbMade}
        <div class="zb-made">
          <strong>What {zbMade.person} does with {zbMade.name}</strong>
          <button type="button" class="zb-link" onclick={zbCopySteps}>{zbCopied ? 'copied' : 'copy the steps'}</button>
          <ol>{#each zbMade.steps as s}<li>{s}</li>{/each}</ol>
        </div>
      {/if}
    </div>
  {/if}

  <!-- ENGINE OUT OF DATE — the most important thing on this screen when it applies. MV3 forbids an
       extension updating itself, so a stale install stays stale FOREVER until the user re-installs by
       hand; without this banner nothing tells them, and they silently run old code (the exact case
       where a consumer zip shipped without the P2P switch and could not download apps at all). -->
  {#if engineStale || showUpdateHelp}
    <div class="update-banner">
      <div class="ub-head">
        <span class="ub-badge">Update available</span>
        <strong>{engineStale ? 'Your installed extension is out of date.' : 'Install the zip you saved.'}</strong>
      </div>
      {#if engineStale}<p class="ub-body">
        Running <code>{runningSha.slice(0, 7)}</code> · available <code>{engineHead.slice(0, 7)}</code>.
        If you let Bae update itself (the line at the top of this page), it installs this on its own. You can also
        install it by hand; it takes about a minute. <strong>Your database is not touched</strong> either way.
      </p>{/if}
      <div class="ub-actions">
        <button class="ub-cta" onclick={doDownloadUpdate} disabled={!!zipping && zipping.startsWith('packaging')}>
          ⬇ Get the update zip
        </button>
        <button class="ub-link" onclick={() => (showUpdateHelp = !showUpdateHelp)}>
          {showUpdateHelp ? 'Hide' : 'How do I install it?'}
        </button>
        {#if zipping}<span class="zipmsg">{zipping}</span>{/if}
        {#if showUpdateHelp}<button class="ub-link" onclick={() => openExtensions()}>Open chrome://extensions</button>{/if}
      </div>
      {#if showUpdateHelp}
        <ol class="ub-steps">
          <li>Press <strong>Get the update zip</strong> above. The .zip lands in your Downloads.</li>
          <li><strong>Extract it</strong> into the folder Bae already runs from and let it replace the files. If you don't know
              where that is, use a new folder that can stay, for example Documents/bae: Chrome runs Bae from there, so don't
              delete or move it later.</li>
          <li>Open <button class="ub-link" onclick={() => openExtensions()}>chrome://extensions</button>
              <button class="ub-copy" onclick={copyExtensionsUrl} title="Copy the address" aria-label="Copy the address">{extCopied ? '✓ copied' : '⧉'}</button>
              (a new tab). <strong>Developer mode</strong>, top right, has to be on.</li>
          <li><strong>Same folder:</strong> press the round arrow on Bae's card. <strong>New folder:</strong> press <strong>Load
              unpacked</strong>, top left, and choose the extracted folder (the one with manifest.json in it). Both replace this
              version and keep your data.
              Never press <strong>Remove</strong> there: that deletes the data.
              </li>
          <li>This dashboard closes. Open it again from the extension's icon; this banner is gone.</li>
          <li>If nothing is collected afterwards, open <button class="ub-link" onclick={() => openExtensions(true)}>this extension’s Details</button>
              and check that <strong>Allow User Scripts</strong> is on.</li>
        </ol>
        <p class="ub-note">
          Your collected data lives in the browser’s storage for this extension, not in the .zip —
          re-installing over the top keeps every capture, snapshot and app.
        </p>
      {/if}
    </div>
  {/if}

  {#if error}<div class="err">Error: {error}</div>{/if}
  {#if loading}<p class="hint">Loading…</p>{/if}

  <!-- SUB-TABS (the maintainer 12-20: the page loaded forever and Data access was lost below the fold). Each tab
       loads only what it shows; the tab is in the URL (atab). -->
  <nav class="atabs">
    {#each ATABS as [k, label]}
      <button class:on={atab === k} onclick={() => setTab(k)}>{label}{#if k === 'access' && accessPending}<span class="badge">{accessPending}</span>{/if}{#if k === 'updates' && updCount}<span class="badge">{updCount}</span>{/if}</button>
    {/each}
  </nav>

  {#if atab === 'gallery'}
  <!-- 0. GALLERY (#37/10) -->
  {#if !gallery.length}<p class="hint">{galleryLoading ? 'Loading the apps…' : 'No apps.'}</p>{:else}
  <section class="gallery">
    <h3>Apps <span class="sub">{gallery.filter((g) => g.enabled).length} enabled of {gallery.filter((g) => !g.offered).length} on this install{#if gallery.some((g) => g.offered)}, {gallery.filter((g) => g.offered).length} more offered by peers{/if}</span></h3>
    <div class="g-cats">
      <button class:on={!gCat} onclick={() => gSetCat('')}>All</button>
      {#each gCategories as c (c)}<button class:on={gCat === c} onclick={() => gSetCat(c)}>{c}</button>{/each}
    </div>
    <div class="g-grid">
      {#each gShown as g (g.slug)}
        <div class="g-card" class:on={g.enabled} class:offered={g.offered} title={g.gallery?.description || g.description || ''}>
          <button class="g-head" onclick={() => gOpenApp(g)} title={g.offered ? 'Not installed yet' : g.enabled ? `Open ${gName(g)}` : `${gName(g)} is off: switch it on to open its screens`}>
            {#if g.icon}<img class="g-icon" src={g.icon} alt="" />
            {:else}<span class="g-icon g-tile" style="background:{gTileColor(g.slug)}">{gName(g).slice(0, 1)}</span>{/if}
            <span class="g-text"><span class="g-name">{gName(g)}</span><span class="g-cat">{gCategory(g)}</span></span>
          </button>
          {#if g.offered}
            <p class="g-tag">{g.gallery?.tagline || 'No description yet.'}</p>
            {#if g.domains?.length}<div class="g-doms">{#each g.domains.slice(0, G_DOMS_SHOWN) as d (d)}<span class="g-dom">{d}</span>{/each}{#if g.domains.length > G_DOMS_SHOWN}<span class="g-more">and {g.domains.length - G_DOMS_SHOWN} more</span>{/if}</div>{/if}
            <p class="g-p2p">Offered by {g.peers} peer{g.peers === 1 ? '' : 's'}.{#if g.cardFrom}{' '}Described by {g.cardFrom}{g.cardTrusted ? '' : ', a peer you have not trusted: this text and logo are its claim'}.{/if}</p>
            <div class="g-act">
              <span class="g-state">not installed</span>
              <button disabled={busy === 'g:' + g.slug} onclick={() => gInstall(g)} title="Copy this app from a peer. It arrives switched off; enable it here when you want it to collect.">Get</button>
            </div>
          {:else}
            <p class="g-tag">{g.gallery?.tagline || g.description}</p>
            {#if g.domains?.length}
              <div class="g-doms">
                {#each (gDomsOpen[g.slug] ? g.domains : g.domains.slice(0, G_DOMS_SHOWN)) as d (d)}<span class="g-dom">{d}</span>{/each}
                {#if g.domains.length > G_DOMS_SHOWN}
                  <button class="g-more" onclick={() => (gDomsOpen = { ...gDomsOpen, [g.slug]: !gDomsOpen[g.slug] })}>{gDomsOpen[g.slug] ? 'see less' : `see ${g.domains.length - G_DOMS_SHOWN} more`}</button>
                {/if}
              </div>
            {/if}
            {#if g.developers?.length}{@render devList(g.developers, 'this app')}{/if}
            {#if g.sharing}<div class="g-p2p" title="Over P2P the app's code is offered to other installs; the tables named here are exchanged with your trusted peers only. Raw captured traffic is never shared.">{g.sharing.private ? 'P2P: code only. Private: the engine never shares its data' : g.sharing.usesP2p ? `P2P: code, and ${g.sharing.shared.length} table(s) with trusted peers: ${g.sharing.shared.join(', ')}` : 'P2P: code only, no data'}</div>{/if}
            <div class="g-act">
              <span class="g-state">{#if g.peers}offered by {g.peers} peer{g.peers === 1 ? '' : 's'}{/if}</span>
              <button class="g-switch" class:on={g.enabled} role="switch" aria-checked={g.enabled} disabled={busy === g.slug}
                title={g.enabled ? 'On: collecting. Click to switch off.' : 'Off. Click to switch on.'}
                onclick={async () => { await toggleApp(g.slug, g.enabled); await loadGallery(); }}>
                <span class="g-knob"></span><span class="g-sw-t">{g.enabled ? 'On' : 'Off'}</span>
              </button>
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </section>
  {/if}

  {/if}

  {#if atab === 'installed'}
  <!-- 1. LOCAL -->
  <section>
    <h3>Local</h3>
    {#if apps.length === 0}
      <p class="hint">No scrapers installed.</p>
    {:else}
      <table>
        <thead><tr><th></th><th>App</th><th>Repo / prefix</th><th class="num">Code</th><th>HEAD</th><th>Source</th><th></th></tr></thead>
        <tbody>
          {#each apps as a (a.id)}
            <tr>
              <td><span class="dot" class:on={!!a.enabled} title={a.enabled ? 'enabled' : 'disabled'}></span></td>
              <td><div class="name">{a.name || a.id}</div><div class="slug">{a.id}</div></td>
              <td><code>{a.scraper_id}</code><div class="slug">{a.table_prefix}</div></td>
              <td class="num">{a.has_code ? 'yes' : '—'}</td>
              <td><code title={a.installed_sha || ''}>{short(a.installed_sha)}</code></td>
              <td class="src">{a.source_kind || '—'}</td>
              <td>
                {#if a.has_code}
                  <button disabled={busy === a.id} onclick={() => toggleApp(a.id, !!a.enabled)}>
                    {a.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button disabled={busy === a.id} onclick={() => doDownloadApp(a.id)}
                    title="Download this app's full git repo (working tree + .git history) as a .zip">⬇ .zip</button>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  {/if}

  {#if atab === 'access'}
  <!-- DATA ACCESS BETWEEN APPS (#1158/1) -->
  {#if !access.rows.length && !access.private.length}<p class="hint">No app asks to read another app's data.</p>{:else}
  <section>
    <h3>Data access <span class="sub">private apps' data stays in this browser and is readable only by the apps you approve here</span></h3>
    {#if access.private.length}<p class="hint">Private apps: {access.private.join(', ')}. Their tables and logins are never shared over P2P.</p>{/if}
    {#if afor && access.rows.some((r) => r.app === afor && r.status !== 'approved')}<p class="hint"><b>{afor}</b> is waiting for these (highlighted): press Approve on each, then go back to the app.</p>{/if}
    {#if accessMsg}<p class="hint">{accessMsg}</p>{/if}
    {#if access.rows.length}
    <table>
      <thead><tr><th>App</th><th>Wants to read</th><th>Status</th><th></th></tr></thead>
      <tbody>
        {#each access.rows as row (row.app + '>' + row.target)}
          <tr class:afor={afor && row.app === afor}>
            <td><b>{row.app}</b>{#if !row.app_private} <span class="sub">(not private: cannot be approved)</span>{/if}</td>
            <td>{row.target}{#if !row.target_private} <span class="sub">(not private: readable anyway)</span>{/if}</td>
            <td>{row.status}{#if row.decided_at} <span class="sub">{row.decided_at}</span>{/if}</td>
            <td>
              {#if row.status !== 'approved'}<button onclick={() => setAccess(row, 'approved')} disabled={!row.app_private}>Approve</button>{/if}
              {#if row.status === 'approved'}<button onclick={() => setAccess(row, 'denied')}>Revoke</button>
              {:else if row.status === 'pending'}<button onclick={() => setAccess(row, 'denied')}>Deny</button>{/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    {/if}
  </section>
  {/if}

  {/if}

  {#if atab === 'updates'}
  <!-- PENDING UPDATES (consent model, #185 plan 13) -->
  {#if engUpd}
  <section>
    <h3>Engine update waiting for you <span class="sub">from a trusted peer, but not every new commit is by a developer you trust</span></h3>
    {#if updMsg}<p class="hint">{updMsg}</p>{/if}
    <div class="upd">
      <p>Engine <code>{engUpd.head.slice(0, 12)}</code> · {engUpd.count} new commit(s) since what this install has (<code>{String(engUpd.installed || '').slice(0, 8)}</code>) · received {engUpd.at?.slice(0, 16).replace('T', ' ')} UTC</p>
      {#if engUpd.error}<p class="flags"><b>The trust check could not run ({engUpd.error}); it is held until you decide.</b></p>{/if}
      {#if engUpd.developers?.length}
        <div class="upd-devs">
          <p>Developers of the new commits:</p>
          <ul>
            {#each engUpd.developers as d (d.id)}
              <li>{#if d.verified}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener">{d.label} ✓</a>{:else}<b>{d.label}</b> <span class="sub">unverified{d.emails?.length ? ' · ' + d.emails.join(', ') : ''}</span>{/if}
                <span class="sub">{d.commits} commit(s)</span>
                {#if !d.trusted}
                  <select value={updTrust[`engine|${d.id}`] || ''} onchange={(e) => (updTrust = { ...updTrust, [`engine|${d.id}`]: e.currentTarget.value })}>
                    <option value="">don't trust</option><option value="trust">{d.id.startsWith('email:') ? 'accept for this one' : 'trust (every app and the engine)'}</option>
                  </select>
                {:else}<span class="sub">trusted</span>{/if}
              </li>
            {/each}
          </ul>
          <p class="hint">Trusted developers' engine updates install by themselves; this one installs only if you press Apply.</p>
        </div>
      {/if}
      <details>
        <summary>Commits</summary>
        <ul>{#each engUpd.commits || [] as c (c.sha)}<li><code>{c.sha.slice(0, 8)}</code> {c.subject} <span class="sub">{c.author}{c.time ? ', ' + new Date(c.time * 1000).toISOString().slice(0, 16).replace('T', ' ') : ''} · {c.signed}</span></li>{/each}</ul>
      </details>
      {#if engUpd.unsigned?.length}<p class="flags"><b>Refused: {engUpd.unsigned.length} new commit(s) without a valid signature ({engUpd.unsigned.slice(0, 5).map((c) => c.sha.slice(0, 8)).join(', ')}). The developer has to sign them.</b></p>{/if}
      <p><button onclick={applyEngUpd} disabled={!!engUpd.unsigned?.length}>Apply</button> <button onclick={declineEngUpd}>Decline (don't offer this version again)</button></p>
    </div>
  </section>
  {/if}
  {#if updLoading && !updates.length}<p class="hint">Reading the waiting updates…</p>{:else if !updates.length}{#if !engUpd}<p class="hint">No update is waiting for your decision.</p>{/if}{:else}
  <section>
    <h3>Updates waiting for your decision <span class="sub">from sources you don't trust; downloaded only, nothing changed yet</span></h3>
    {#if updMsg}<p class="hint">{updMsg}</p>{/if}
    {#each updates as u (u.ref + u.head)}
      <div class="upd">
        {#if u.error}
          <p><b>{u.slug}</b> from {u.ref?.split('/')[2]}: could not read this update ({u.error})</p>
        {:else}
          <p><b>{u.slug}</b> from <b>{u.ref.split('/')[2].replace(/^(untrusted|pending)-/, '')}</b> {u.reason === 'developers' ? '(a trusted peer, but not every developer is trusted)' : '(not a trusted source)'}: {RELATION[u.relation] || u.relation}{#if u.kept} · kept for later{/if}</p>
          {#if u.allTrustedSigned}<p><b>All commits signed by trusted signers</b> ({[...new Set(u.commits.map((c) => c.signer))].join(', ')})</p>{:else if u.commits.some((c) => c.sigStatus === 'bad')}<p class="flags"><b>BAD SIGNATURE on at least one commit: review in detail before applying</b></p>{/if}
          {#if u.unsigned?.length}<p class="flags"><b>Refused: {u.unsigned.length} new commit(s) without a valid signature ({u.unsigned.slice(0, 5).map((c) => c.sha.slice(0, 8)).join(', ')}). The developer has to sign them.</b></p>{/if}
          {#if u.developers?.length}
            <div class="upd-devs">
              <p>{u.developersTrusted ? 'Every developer of this app is trusted by you.' : 'Developers you have not trusted for this app (why it waits):'}</p>
              <ul>
                {#each u.developers as d (d.id)}
                  <li>{#if d.verified}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener">{d.label} ✓</a>{:else}<b>{d.label}</b> <span class="sub">unverified{d.emails?.length ? ' · ' + d.emails.join(', ') : ''}</span>{/if}
                    <span class="sub">{d.commits} commit(s)</span>
                    {#if !d.trusted}
                      <select value={updTrust[`${u.ref}|${d.id}`] || ''} onchange={(e) => (updTrust = { ...updTrust, [`${u.ref}|${d.id}`]: e.currentTarget.value })}>
                        <option value="">don't trust</option><option value="trust">{d.id.startsWith('email:') ? 'accept for this one' : 'trust (every app and the engine)'}</option>
                      </select>
                    {:else}<span class="sub">trusted</span>{/if}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          <p class="hint">{u.filesChanged} file(s) changed, +{u.plus} / -{u.minus} lines · {u.commits.length}{u.commitsTruncated ? '+' : ''} commit(s)</p>
          {#if u.flags.length || u.newHosts.length}
            <ul class="flags">
              {#each u.flags as f}<li>{f}</li>{/each}
              {#if u.newHosts.length}<li>new network destinations in the code: {u.newHosts.join(', ')}</li>{/if}
            </ul>
          {/if}
          <details>
            <summary>Commits</summary>
            <ul>{#each u.commits as c}<li><code>{c.sha.slice(0, 8)}</code> {c.subject} <span class="sub">{c.author}{c.time ? ', ' + new Date(c.time * 1000).toISOString().slice(0, 16).replace('T', ' ') : ''} · {c.signed}</span></li>{/each}</ul>
          </details>
          <details open={!!updOpen[u.ref]} ontoggle={(e) => (updOpen = { ...updOpen, [u.ref]: e.currentTarget.open })}>
            <summary>Review in detail: files</summary>
            <ul>{#each u.files as f}<li><code>{f.path}</code> {f.status}{f.binary ? ' (binary)' : ` +${f.plus}/-${f.minus}`}</li>{/each}</ul>
          </details>
          <p>
            <button onclick={() => applyUpdate(u)}>Apply</button>
            <button onclick={() => keepUpdate(u)} disabled={u.kept}>Keep (decide later)</button>
            <button onclick={() => purgeUpdate(u)}>Purge (never offer this again)</button>
          </p>
        {/if}
      </div>
    {/each}
  </section>
  {/if}

  {/if}

  {#if atab === 'peers'}
  <!-- 2. REMOTE -->
  <section>
    <h3>Remote <span class="sub">advertised by peers (persists offline)</span></h3>
    {#if peerScrapers.length === 0}
      <p class="hint">No peer apps seen yet. (Connect in the Network tab; peers' apps appear here.)</p>
    {:else}
      <table>
        <thead><tr><th>Peer</th><th>App</th><th>Repo</th><th>HEAD</th><th class="num">Code</th><th>Auto-pull</th><th></th></tr></thead>
        <tbody>
          {#each peerScrapers as ps, i (ps.peer_id + ps.slug)}
            <tr>
              <td class="src">{ps.display_name || ps.peer_id.slice(0, 8)}</td>
              <td><div class="name">{ps.slug}</div></td>
              <td><code>{ps.scraper_id || '—'}</code></td>
              <td><code>{short(ps.head)}</code></td>
              <td class="num">{(ps.object_count ?? 0).toLocaleString()}</td>
              <td class="autopull">
                {#if firstRowForPeer.has(i)}
                  <label title="auto-pull+merge EVERYTHING this peer offers (incl. new apps) — one grant per peer, for an instance you own"><input type="checkbox" checked={peerWideOn(ps.peer_id)} onchange={() => toggleAutoPull(ps.peer_id, '*')} /> all</label>
                {/if}
                <label title="auto-pull+merge just this app from this peer" class:implied={peerWideOn(ps.peer_id)}><input type="checkbox" checked={apOn(ps.peer_id, ps.slug) || peerWideOn(ps.peer_id)} disabled={peerWideOn(ps.peer_id)} onchange={() => toggleAutoPull(ps.peer_id, ps.slug)} /> this</label>
              </td>
              <td class="rowact">
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doAnalyze(ps)}>Analyze</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doPull(ps)} title="pull into our local install as a remote-tracking branch (refs/remotes/<peer>/master) — then merge/analyze locally">Pull</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doClone(ps, false)} title="install as a separate local app (keeps origin repo identity)">Clone</button>
                <button disabled={busy === ps.peer_id + ps.slug} onclick={() => doClone(ps, true)} title="new independent repo identity">Fork</button>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  {/if}

  {#if atab === 'trust'}
  <!-- TRUST GROUPS -->
  <section>
    <h3>Trust groups <span class="sub">anyone holding the same secret is trusted peer-wide (app code + data), whatever identity it shows</span></h3>
    {#if trustGroups.filter((g) => !g.zip).length === 0}
      <p class="hint">No trust secrets. Add one below — every instance that holds the same secret trusts the others automatically.</p>
    {:else}
      <table>
        <thead><tr><th>Group</th><th>Secret</th><th>Room</th><th>Trusted peers now</th><th></th></tr></thead>
        <tbody>
          {#each trustGroups.filter((g) => !g.zip) as g (g.label)}
            <tr>
              <td><div class="name">{g.label}</div></td>
              <td><code title="first 2 characters … length">{g.secretHint}</code></td>
              <td><code>{g.room}</code>{#if !g.joined} <span class="sub">(not joined — P2P off?)</span>{/if}</td>
              <td>{g.peers.length ? g.peers.join(', ') : '—'}</td>
              <td class="rowact"><button onclick={() => dropTrustGroup(g.label)}>Remove</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
    <form class="tg-add" onsubmit={(e) => { e.preventDefault(); addTrustGroup(); }}>
      <input placeholder="label (e.g. dev-fleet)" bind:value={tgLabel} />
      <input type="password" placeholder="shared secret (≥ 8 chars)" bind:value={tgSecret} autocomplete="off" />
      <button type="submit" disabled={!tgLabel.trim() || tgSecret.length < 8}>Add / replace</button>
      {#if tgMsg}<span class="err">{tgMsg}</span>{/if}
    </form>
  </section>

  <!-- CONSUMER ZIPS (#37 pyramid): one group per zip; parent = a zip built here, child = the zip this install came from -->
  {#if trustGroups.some((g) => g.zip)}
    <section>
      <h3>Consumer zips <span class="sub">each zip has its own secret: built here = it sends its data up to us; built elsewhere = we take code + data from that parent and send ours up</span></h3>
      <table>
        <thead><tr><th>Zip</th><th>Role</th><th>Apps</th><th>Parent</th><th>Members (depth)</th><th>Created</th><th></th></tr></thead>
        <tbody>
          {#each trustGroups.filter((g) => g.zip) as g (g.label)}
            <tr>
              <td><div class="name">{g.zip.zipId}</div>{#if g.zip.note}<div class="sub">{g.zip.note}</div>{/if}{#if !g.joined}<div class="sub">(room not joined: P2P off?)</div>{/if}</td>
              <td>{g.zip.role === 'parent' ? 'built here' : 'built by parent'}</td>
              <td>{g.zip.apps?.length ? g.zip.apps.join(', ') : 'all'}</td>
              <td>{g.zip.role === 'child' ? (g.zip.parentName || '—') : 'this install'}</td>
              <td>{#if g.zip.members?.length}{g.zip.members.map((m) => `${m.name} (${m.depth})`).join(', ')}{:else}—{/if}</td>
              <td>{g.zip.createdAt ? String(g.zip.createdAt).slice(0, 16).replace('T', ' ') : '—'}</td>
              <td class="rowact"><button title="Leave this zip's rooms and refuse its data from now on (its past rows stay, attributed; purge is a separate step, see docs/CONSUMER-EXTENSIONS.md)"
                onclick={() => { if (confirm(`Revoke zip ${g.zip.zipId}? Its rooms are left at once and nothing more is taken from it.`)) dropTrustGroup(g.label); }}>Revoke</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
    </section>
  {/if}

  {/if}

  {#if atab === 'peers'}
  <!-- 3. RELATIONS -->
  {#if analysis}
    <section>
      <h3>Genealogy
        <span class="sub">{analyzingFor?.localSlug || '(no local install)'} ↔ peer {analyzingFor?.slug}</span>
      </h3>
      <div class="rel">
        <span class="badge rel-{analysis.relation}">{relLabel[analysis.relation] || analysis.relation}</span>
        <span class="counts">ours +{analysis.ahead} · theirs +{analysis.behind}</span>
        {#if analysis.base}<span class="counts">base <code>{short(analysis.base)}</code></span>{/if}
      </div>
      {#if diagramSvg}
        <div class="diagram">{@html diagramSvg}</div>
      {:else}
        <p class="hint">No diagram (identical or single-lineage).</p>
      {/if}

      <!-- Merge action — context-aware on the relation -->
      <div class="merge">
        {#if canMerge && analyzingFor?.localSlug}
          <button class="primary" disabled={merging || !!conflicts} onclick={doMerge}>
            {merging ? 'Merging…' : mergeVerb}
          </button>
        {:else if analysis.relation === 'same'}
          <span class="hint">In sync — nothing to merge.</span>
        {:else if analysis.relation === 'ahead'}
          <span class="hint">We're ahead — nothing to pull (peer could pull from us).</span>
        {:else if analysis.relation === 'unrelated'}
          <span class="hint">Unrelated histories — cannot merge.</span>
        {:else if !analyzingFor?.localSlug}
          <span class="hint">No local install of this repo — use Clone first.</span>
        {/if}
        {#if mergeMsg}<span class="merge-msg">{mergeMsg}</span>{/if}
      </div>

      <!-- Per-file conflict resolution (diverged merge with overlapping edits) -->
      {#if conflicts}
        <div class="conflicts">
          <h4>Resolve {conflicts.length} conflict(s)</h4>
          <table>
            <thead><tr><th>File</th><th>Keep</th></tr></thead>
            <tbody>
              {#each conflicts as c (c.path)}
                <tr>
                  <td><code>{c.path}</code>
                    <div class="slug">ours {short(c.ours) } · theirs {short(c.theirs)}{c.base ? ` · base ${short(c.base)}` : ' · (added both sides)'}</div>
                  </td>
                  <td>
                    <label><input type="radio" bind:group={resolutions[c.path]} value="ours" /> ours</label>
                    <label><input type="radio" bind:group={resolutions[c.path]} value="theirs" /> theirs</label>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
          <button class="primary" disabled={merging} onclick={completeMerge}>
            {merging ? 'Completing…' : 'Complete merge'}
          </button>
          <button disabled={merging} onclick={() => { conflicts = null; conflictBundle = null; mergeMsg = 'merge cancelled'; }}>Cancel</button>
        </div>
      {/if}
    </section>
  {/if}
  {/if}

  <p class="hint footnote">
    Each app is a git repo in the extension DB. <b>Clone</b> keeps the origin repo identity
    (same repo, new local name). <b>Fork</b> mints a new independent identity. Cloned apps
    arrive <b>disabled</b> — enable to instantiate &amp; collect.
  </p>
  {#if trustAsk}
    <div class="modal-bg">
      <div class="modal">
        <h3>Enable {trustAsk.slug}?</h3>
        <h4>Who wrote it</h4>
        <p class="hint">A developer is <i>verified</i> when their commits are signed with a key their GitHub account publishes.
          Updates that arrive over P2P install by themselves only when every developer of the app is trusted; otherwise they
          wait for you on the Updates tab.</p>
        <table class="trust-t">
          <tbody>
            {#each trustAsk.developers as d (d.id)}
              <tr>
                <td>{#if d.verified}<a href={'https://github.com/' + d.github} target="_blank" rel="noopener">{d.label}</a> <span class="ok">verified</span>{:else}<b>{d.label}</b> <span class="unv-t">UNVERIFIED</span>{/if}
                  <div class="sub">{d.commits} commit(s){d.signed ? `, ${d.signed} signed` : ''}{d.bad ? `, ${d.bad} with a BAD signature` : ''} · {d.emails.join(', ')}</div></td>
                <td class="trust-c">
                  <label><input type="radio" name={'t-' + d.id} checked={trustAsk.choice[d.id] === 'none'} onchange={() => (trustAsk.choice[d.id] = 'none')} /> don't trust</label>
                  <label><input type="radio" name={'t-' + d.id} checked={trustAsk.choice[d.id] === 'trust'} onchange={() => (trustAsk.choice[d.id] = 'trust')} /> {d.id.startsWith('email:') ? 'accept for this app' : 'trust (every app and the engine)'}</label>
                </td>
              </tr>
            {/each}
            {#if !trustAsk.developers.length}<tr><td class="hint">No history to show (the app's commits are not in this store).</td></tr>{/if}
          </tbody>
        </table>
        <h4>What it shares over P2P</h4>
        {#if trustAsk.sharing?.error}<p class="hint">Could not read its manifest: {trustAsk.sharing.error}</p>
        {:else if trustAsk.sharing}
          <p><b>{trustAsk.sharing.private ? 'Private app: the engine never shares its data over P2P.' : trustAsk.sharing.usesP2p ? 'Uses P2P for data.' : 'Shares no data over P2P.'}</b></p>
          <p class="hint">{trustAsk.sharing.code}</p>
          <p class="hint">{trustAsk.sharing.data}</p>
          {#if trustAsk.sharing.tables.length}
            <ul class="share-l">
              {#each trustAsk.sharing.tables as tb (tb.table)}
                <li><code>{tb.table}</code> · <b>{tb.shared ? 'shared' : 'kept here'}</b> <span class="sub">({tb.why})</span>
                  {#if tb.doc}<div>{tb.doc}</div>{/if}
                  {#if tb.columns.length}<div class="sub">Fields: {tb.columns.join(', ')}</div>{/if}</li>
              {/each}
            </ul>
          {/if}
        {/if}
        <p class="modal-act"><button class="primary" onclick={() => answerTrust(true)}>Enable</button> <button onclick={() => answerTrust(false)}>Cancel</button></p>
      </div>
    </div>
  {/if}
</div>

<style>
  /* Engine-out-of-date banner. Deliberately the loudest element on the page: it is the only thing
     that tells a user their extension is stale, and MV3 means it stays stale until they act. */
  .update-banner { border: 1px solid #b0642a; border-left: 4px solid #d2802f; background: #fff8f0;
                   border-radius: 6px; padding: 12px 14px; margin: 12px 0 16px; }
  .ub-head { display: flex; align-items: center; gap: 9px; margin-bottom: 6px; }
  .ub-badge { background: #d2802f; color: #fff; font-size: 10.5px; font-weight: 700; letter-spacing: .04em;
              text-transform: uppercase; padding: 2px 7px; border-radius: 3px; }
  .ub-body { margin: 0 0 10px; font-size: 12.5px; color: #4a3a2a; line-height: 1.5; }
  .ub-body code, .ub-steps code { background: #f0e2d2; padding: 1px 5px; border-radius: 3px; font-size: 11.5px; }
  .ub-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .ub-cta { background: #d2802f; color: #fff; border: none; border-radius: 4px; padding: 7px 13px;
            font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .ub-cta:disabled { opacity: .55; cursor: default; }
  .ub-link { background: none; border: none; color: #8a5a22; text-decoration: underline; cursor: pointer;
             font-size: 12px; padding: 0; }
  .ub-copy { background: none; border: none; color: #8a5a22; cursor: pointer; font-size: 12px; padding: 0 2px; }
  .ub-steps { margin: 12px 0 6px; padding-left: 22px; font-size: 12.5px; line-height: 1.75; color: #4a3a2a; }
  .ub-note { margin: 4px 0 0; font-size: 11.5px; color: #6b5a48; font-style: italic; }

  .apps { padding: 16px; max-width: 1100px; }
  .header { display: flex; align-items: baseline; justify-content: space-between; }
  .actions { display: flex; align-items: center; gap: 12px; }
  .ai { font-size: 12px; color: #666; }
  .zipmsg { font-size: 12px; color: #1a73e8; }
  .zipb { border: 1px solid #dadce0; border-radius: 6px; padding: 10px 14px; margin: 8px 0 14px; background: #fafbfc; }
  .zipb h3 { margin: 0 0 4px; font-size: 15px; }
  .zb-sub { margin: 0 0 8px; font-size: 12px; color: #5f6368; }
  .zb-person { display: block; margin: 0 0 10px; font-size: 13px; }
  .zb-person input { margin-left: 6px; padding: 4px 8px; width: 220px; max-width: 100%; font: inherit; }
  .zb-made { margin-top: 12px; font-size: 13px; max-width: 720px; }
  .zb-made ol { margin: 6px 0 0; padding-left: 20px; line-height: 1.5; }
  .zb-app { margin: 4px 0; }
  .engine-rev { font-size: 12px; color: #5f6368; margin: -4px 0 6px; }
  .engine-rev code { font-size: 12px; }
  .er-new { color: #b3261e; font-weight: 600; margin-left: 4px; }
  .er-ok { color: #188038; margin-left: 4px; }
  .atabs { display: flex; gap: 4px; border-bottom: 1px solid #ccc; margin: 8px 0 12px; flex-wrap: wrap; }
  .atabs button { border: 1px solid #ccc; border-bottom: none; background: #f4f4f4; padding: 6px 14px; cursor: pointer; border-radius: 4px 4px 0 0; }
  .atabs button.on { background: #fff; font-weight: 600; }
  .atabs .badge { margin-inline-start: 6px; background: #d33; color: #fff; border-radius: 8px; padding: 0 6px; font-size: 11px; }
  .g-devs { font-size: 11px; color: #444; margin: 4px 0; } .g-devs a { color: #0645ad; } .g-devs .unv { color: #000; }
  .g-devs .untr { color: #a60; } .g-p2p { font-size: 11px; color: #666; }
  .upd-devs ul { margin: 4px 0; } .upd-devs select { margin-inline-start: 8px; font-size: 11px; }
  .modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.35); display: flex; align-items: flex-start; justify-content: center; z-index: 50; overflow: auto; padding: 40px 0; }
  .modal { background: #fff; border-radius: 6px; padding: 16px 20px; max-width: 760px; width: 92%; box-shadow: 0 6px 30px rgba(0,0,0,.3); }
  .modal h4 { margin: 14px 0 4px; } .trust-t td { vertical-align: top; padding: 4px 8px; border-bottom: 1px solid #eee; }
  .trust-c label { display: block; white-space: nowrap; } .ok { color: #070; font-size: 11px; } .unv-t { color: #b00; font-size: 11px; font-weight: 700; }
  .share-l li { margin-bottom: 6px; } .modal-act { margin-top: 14px; } .modal .primary { font-weight: 600; }
  /* #37/10 app gallery */
  .g-cats { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 10px; }
  .g-cats button { border: 1px solid #dadce0; background: #fff; border-radius: 14px; padding: 3px 10px; font-size: 12px; cursor: pointer; }
  .g-cats button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; }
  .g-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .g-card { border: 1px solid #dadce0; border-radius: 10px; padding: 10px; background: #fff; display: flex; flex-direction: column; gap: 6px; }
  .g-card.on { border-color: #89b4fa; box-shadow: 0 0 0 1px #89b4fa inset; }
  .g-card.offered { border-style: dashed; background: #fafafa; }
  .g-doms { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .g-dom { font-size: 11px; color: #3c4043; background: #f1f3f4; border-radius: 10px; padding: 1px 7px; }
  .g-more { background: none; border: none; padding: 0 2px; color: #1a73e8; cursor: pointer; font-size: 11px; }
  .g-switch { position: relative; display: inline-flex; align-items: center; width: 58px; height: 24px; border-radius: 12px;
    border: none; background: #c4c7c5; cursor: pointer; padding: 0; transition: background 0.18s; flex: none; }
  .g-switch.on { background: #1a73e8; }
  .g-switch:disabled { opacity: 0.6; cursor: wait; }
  .g-knob { position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3); transition: left 0.18s; }
  .g-switch.on .g-knob { left: 37px; }
  .g-sw-t { font-size: 11px; font-weight: 600; color: #fff; width: 100%; text-align: right; padding-right: 8px; }
  .g-switch.on .g-sw-t { text-align: left; padding-left: 9px; padding-right: 0; }
  .g-head { display: flex; align-items: center; gap: 10px; background: none; border: none; padding: 0; text-align: left; cursor: pointer; }
  .g-card.on .g-head:hover .g-name { color: #1a73e8; text-decoration: underline; }
  .g-card:not(.on) .g-head { cursor: default; }
  .g-icon { width: 44px; height: 44px; border-radius: 10px; object-fit: contain; flex: none; }
  .g-tile { display: inline-flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: 20px; }
  .g-text { display: flex; flex-direction: column; }
  .g-name { font-weight: 600; font-size: 14px; color: #202124; }
  .g-cat { font-size: 11px; color: #5f6368; }
  .g-tag { margin: 0; font-size: 12px; color: #3c4043; }
  .g-desc { margin: 0; font-size: 12px; color: #5f6368; }
  .g-act { display: flex; align-items: center; gap: 6px; margin-top: auto; }
  .g-state { font-size: 11px; color: #5f6368; flex: 1; }
  .zb-bulk { display: flex; gap: 6px; align-items: center; margin: 0 0 8px; }
  .zb-bulk-t { font-size: 12px; color: #5f6368; margin-right: 8px; }
  .zb-link { background: none; border: none; padding: 0; color: #1a73e8; cursor: pointer; font-size: 12px; text-decoration: underline; }
  .zb-tables { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 2px 0 6px 22px; font-size: 12px; }
  .zb-dim { color: #80868b; font-size: 12px; }
  .zb-opts { display: flex; flex-direction: column; gap: 4px; margin: 8px 0; font-size: 13px; }
  .zb-warn { color: #b3261e; }
  .zb-warn-box { background: #fce8e6; color: #b3261e; border-radius: 4px; padding: 6px 8px; font-size: 12px; }
  h2 { margin: 0 0 12px; } h3 { margin: 18px 0 8px; font-size: 14px; }
  .sub { font-size: 12px; font-weight: 400; color: #888; margin-left: 8px; }
  .upd { border: 1px solid #ccc; border-radius: 6px; padding: 8px 12px; margin: 8px 0; }
  .upd .flags li { color: #a40; }
  section { margin-bottom: 8px; }
  .err { color: #c00; padding: 8px; background: #fce8e6; border-radius: 4px; margin-bottom: 12px; }
  .hint { color: #888; font-size: 13px; }
  .footnote { margin-top: 18px; border-top: 1px solid #eee; padding-top: 10px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #eee; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: #888; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .name { font-weight: 600; } .slug { font-size: 11px; color: #888; font-family: monospace; }
  code { font-family: monospace; font-size: 12px; background: #f3f3f3; padding: 1px 4px; border-radius: 3px; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #ccc; }
  .dot.on { background: #0d904f; }
  .src { font-size: 12px; color: #666; }
  .rowact { white-space: nowrap; } .rowact button { margin-right: 4px; }
  .autopull { white-space: nowrap; font-size: 11px; }
  .autopull label { margin-right: 8px; color: #555; }
  .autopull label.implied { color: #aaa; }
  button { font-size: 12px; padding: 3px 9px; cursor: pointer; }
  button.primary { background: #1a73e8; color: #fff; border: 1px solid #1a73e8; border-radius: 3px; font-weight: 600; }
  button.primary:disabled { opacity: 0.5; cursor: default; }
  .merge { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
  .merge-msg { font-size: 12px; color: #1a73e8; }
  .conflicts { margin-top: 12px; border: 1px solid #fde0a0; background: #fffbf0; border-radius: 4px; padding: 10px; }
  .conflicts h4 { margin: 0 0 8px; font-size: 13px; color: #b06000; }
  .conflicts label { margin-right: 10px; font-size: 12px; }
  .conflicts table { margin-bottom: 10px; }
  .rel { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
  .counts { font-size: 12px; color: #666; }
  .badge { font-size: 11px; font-weight: 600; text-transform: uppercase; padding: 2px 8px; border-radius: 3px; }
  .rel-same { background: #eee; color: #666; }
  .rel-ahead { background: #e6f4ea; color: #0d904f; }
  .rel-behind { background: #e8f0fe; color: #1a73e8; }
  .rel-diverged { background: #fef7e0; color: #b06000; }
  .rel-unrelated { background: #fce8e6; color: #c00; }
  .diagram { overflow-x: auto; border: 1px solid #eee; border-radius: 4px; padding: 10px; background: #fafafa; }
  .tg-add { display: flex; gap: 6px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .tg-add input { min-width: 180px; }
  .tg-add .err { color: #e66; }
  tr.afor td { background: #fff6d6; }
</style>
