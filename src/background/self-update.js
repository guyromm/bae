// BAE UPDATES ITSELF ON AN ORDINARY COMPUTER (#37/18). Chrome never replaces the files of an unpacked extension, but the
// extension may write them once the user has picked its folder (dashboard: SelfUpdateBar.svelte) and answered "Allow on
// every visit". The newer build is already here: it comes over P2P with the engine. Every hour this asks the worker for it
// (scraper:engine-self-update: only a build signed by a trusted developer whose every file matches its id), writes the files
// and reloads. The database stays: same folder, same extension id.
// Order: files with new names first, then the rest, manifest.json, build-stamp.txt last. Each file is replaced as a whole
// (createWritable swaps on close), so a cut-off write leaves old and new files that both load; the next check finishes it.
// Never written: the files that belong to this install (OWN).
import { getDir, writeFile, readText } from '../shared/own-folder.js';

const KEY = 'self_update', MAX_TRIES = 3, QUIET_MS = 10 * 60000, LONGEST_WAIT_MS = 24 * 3600000;
export const OWN = new Set(['bootstrap.json', 'bundled-apps.json']);
export const safePath = (p) => typeof p === 'string' && p.length < 300 && /^[\w@.+ -]+(\/[\w@.+ -]+)*$/.test(p) && !p.split('/').some((x) => x === '..' || x === '.');
export function writeOrder(paths, old = new Set()) {
  const rank = (p) => (p === 'build-stamp.txt' ? 3 : p === 'manifest.json' ? 2 : old.has(p) ? 1 : 0);
  return [...paths].sort((a, b) => rank(a) - rank(b));
}
const listOf = (text) => { try { const v = JSON.parse(text); return (Array.isArray(v) ? v : v?.files || []).map((x) => (typeof x === 'string' ? x : x?.path)).filter(safePath); } catch { return []; } };
const bytes = (hex) => { const b = new Uint8Array(hex.length >> 1); for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.substr(i * 2, 2), 16); return b; };

// call(msg, timeoutMs): the worker; reload(): closes the database and reloads the extension; log(level, msg)
export function createSelfUpdate({ call, reload, log }) {
  let running = null;
  const load = async () => (await chrome.storage.local.get(KEY))[KEY] || {};
  const save = async (o) => chrome.storage.local.set({ [KEY]: { ...(await load()), ...o } });
  const perm = async (dir) => (dir ? dir.queryPermission({ mode: 'readwrite' }) : 'none');

  const dashboards = () => chrome.tabs.query({ url: chrome.runtime.getURL('src/dashboard-host/*') });
  // Somebody is looking at Bae now, or a round runs in their own tab: a reload would close the one and cut off the other.
  // lastAccessed is when a tab BECAME active, so one that is in front of the focused window counts however long ago that was.
  // A dashboard left in front for a day no longer holds the update back (it is opened again); a round always does.
  async function inUse(tabs, waitedMs) {
    const focused = new Set((await chrome.windows.getAll()).filter((w) => w.focused).map((w) => w.id));
    if (waitedMs < LONGEST_WAIT_MS && tabs.some((t) => (t.active && focused.has(t.windowId)) || Date.now() - (t.lastAccessed || 0) < QUIET_MS)) return 'the dashboard is in use';
    const r = await call({ type: 'db:query', sql: `SELECT MAX(CAST(value AS INTEGER)) AS t FROM _meta WHERE substr(key, -13) = 'user_round_ms'`, params: [] }, 30000);
    return Date.now() - (Number(r?.rows?.[0]?.t) || 0) < 30 * 60000 ? "a round runs in the user's own tab" : null;
  }

  async function run(now) {
    const dir = await getDir(), p = await perm(dir);
    if (p !== 'granted') return { state: p };
    const stamp = Number((await (await fetch(chrome.runtime.getURL('build-stamp.txt'), { cache: 'no-store' })).text()).trim());
    const b = await call({ type: 'scraper:engine-self-update', stamp }, 120000);
    if (b?.error) throw new Error(b.error);
    if (!b?.ready) return { state: 'current', why: b?.why };
    const st = await load(), tries = st.sha === b.sha ? st.tries || 0 : 0;
    if (tries >= MAX_TRIES && !now) return { state: 'failed', why: st.error || 'the new version did not start' };
    const tabs = await dashboards();
    if (!now) {
      const since = st.waitSha === b.sha ? st.waitSince : Date.now(), why = await inUse(tabs, Date.now() - since);
      if (why) { await save({ waitSha: b.sha, waitSince: since }); return { state: 'waiting', why }; }
    }
    // the reload closes every dashboard: these come back, on the same screen
    const reopen = tabs.map((t) => ({ url: t.url, active: !!t.active }));
    if (b.files.some((f) => !safePath(f.path))) throw new Error('the build has a file name that is not allowed');
    const files = new Map(b.files.filter((f) => !OWN.has(f.path)).map((f) => [f.path, f.hex]));
    if (!files.has('manifest.json') || !files.has('build-stamp.txt')) throw new Error('the build is not complete');
    const old = new Set(listOf(await readText(dir, 'files.json')));
    await save({ sha: b.sha, from: b.from, tries: tries + 1, state: 'writing', at: Date.now(), error: null, reopen, stale: [...new Set([...old, ...(st.stale || [])])].filter((x) => !files.has(x) && !OWN.has(x)) });
    // the build-stamp poll (index.js) would reload on its own the moment the last file lands; this does it, once
    await chrome.storage.local.set({ lastAutoReload: Date.now() });
    for (const path of writeOrder(files.keys(), old)) await writeFile(dir, path, bytes(files.get(path)));
    await save({ state: 'written' });
    await chrome.storage.local.set({ lastAutoReload: Date.now() });
    log('info', `self-update: ${files.size} files of engine ${b.sha.slice(0, 8)} written, reloading (was ${String(b.from).slice(0, 8)})`);
    await reload();
    return { state: 'written' };
  }
  const check = (now = false) => (running ||= run(now).catch(async (e) => {
    const error = String(e?.message || e).slice(0, 200);
    await save({ error, errorAt: Date.now() }).catch(() => {});
    log('error', `self-update failed: ${error}`);
    return { state: 'error', why: error };
  }).finally(() => { running = null; }));

  // After a start: did the version that was written come up? Then the files only the old one used go, and the dashboards
  // that were open come back.
  async function started() {
    const st = await load();
    if (st.state !== 'written' && st.state !== 'writing') return;
    if (st.reopen?.length) { await save({ reopen: [] }); for (const t of st.reopen) await chrome.tabs.create({ url: t.url, active: t.active }); }   // also when the old version came back
    const r = await call({ type: 'db:query', sql: `SELECT value FROM _meta WHERE key = 'running_build_sha'`, params: [] }, 60000);
    if (r?.rows?.[0]?.value !== st.sha) return;   // still the old one: the next check writes it again (MAX_TRIES)
    const dir = await getDir();
    const may = (await perm(dir)) === 'granted';   // before "Allow on every visit" the reload took it away: the next update removes them
    if (may) for (const p of st.stale || []) { try { const parts = p.split('/'), n = parts.pop(); let d = dir; for (const x of parts) d = await d.getDirectoryHandle(x); await d.removeEntry(n); } catch { /* gone */ } }
    await save({ state: 'done', doneAt: Date.now(), tries: 0, stale: may ? [] : st.stale || [], error: null });
    log('info', `self-update: running engine ${st.sha.slice(0, 8)}`);
  }
  const status = async () => { const st = await load(); return { permission: await perm(await getDir()), state: st.state || null, sha: st.sha || null, doneAt: st.doneAt || null, error: st.error || null, busy: !!running }; };
  return { check, started, status };
}
