// A HOSTILE PEER AGAINST A REAL EXTENSION (#1102 item 7). Starts the built extension in a throwaway browser that captures
// a local test site, and a second browser whose page joins its P2P rooms and misbehaves: reconnect loop with new ids (the
// 12-16 outage), catalog flood, giant catalogs, offers that are never delivered, request flood, garbage, a crowd of ids.
// PASS = capture under every attack keeps >= 90% of the quiet rate and the database keeps answering.
// ISOLATED: the copy's relay and tracker addresses are rewritten to a private relay on this machine, and both browsers
// resolve no host but 127.0.0.1. It never touches the running Chrome, its profile or the live P2P network.
// Usage: node tools/test-p2p-hostile.mjs [--dist DIR] [--only mode/room,...] [--seconds 25] [--busy 40] [--apps 40] [--commits 300] [--keep] [--why] [--profile]
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { startRelay } from './p2p-test-relay.mjs';
import { signArgs } from './test-signing.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const COMMITS = Number(arg('commits', 300)), APPS = Number(arg('apps', 40));
const SECS = Number(arg('seconds', 25)), DIST = resolve(arg('dist', join(ROOT, 'dist'))), ONLY = arg('only', '')?.split(',').filter(Boolean);
const CHROME = process.env.CfT_CHROME || join(homedir(), '.cache/chrome-for-testing/chrome-linux64/chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = mkdtempSync(join(tmpdir(), 'p2p-hostile-')), procs = [];
const cleanup = () => { for (const p of procs) try { process.kill(-p.pid, 'SIGKILL'); } catch {} if (!process.argv.includes('--keep')) try { execFileSync('sleep', ['1']); rmSync(W, { recursive: true, force: true, maxRetries: 5 }); } catch {} };
process.on('exit', cleanup); for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(130));

// ---- the test site, the attacker's page, and what the attacker reports ----
const js = (await build({ entryPoints: [join(ROOT, 'tools/p2p-hostile-peer.js')], bundle: true, write: false, format: 'iife', define: { global: 'globalThis' } })).outputFiles[0].text;
const seen = {}; let asked = 0;
const web = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/item') { asked++; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ i: Number(u.searchParams.get('i')), pad: 'x'.repeat(2000) })); }
  if (u.pathname === '/report') { const k = u.searchParams.get('what'); seen[k] = (seen[k] || 0) + 1; return res.end(); }
  res.setHeader('content-type', 'text/html');
  if (u.pathname === '/site') return res.end(`<script>let i=0;setInterval(()=>fetch('/api/item?i='+(++i)),250)</script>`);
  if (u.pathname === '/attack') return res.end(`<script>${js.replaceAll('</script', '<\\/script')}</script>`);
  res.end('');
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${web.address().port}`, relay = await startRelay(), relayUrl = `ws://127.0.0.1:${relay.port}`;

// ---- the extension copy: every relay and tracker address becomes the private one ----
const ext = join(W, 'ext'); cpSync(DIST, ext, { recursive: true });
const RELAYS = ['nos.lol', 'relay.snort.social', 'relay.primal.net', 'offchain.pub', 'relay.nostr.net', 'nostr.bitcoiner.social'];
let left = 0;
for (const f of readdirSync(ext, { recursive: true })) {
  const p = join(ext, f); if (!/\.js$/.test(f) || !statSync(p).isFile()) continue;
  const s = readFileSync(p, 'utf8'); if (!s.includes('wss://')) continue;
  const t = s.replace(/wss:\/\/([a-z0-9.-]+\.[a-z]+)(:\d+)?/g, (_, h) => RELAYS.includes(h) ? `${relayUrl}/relay/${RELAYS.indexOf(h)}` : `${relayUrl}/none`);
  left += (t.match(/wss:\/\/[a-z0-9-]+\.[a-z]/g) || []).length; writeFileSync(p, t);
}
if (left) throw new Error(`${left} public address(es) left in the copy`);
const launch = (name, args) => new Promise((ok, no) => {
  const p = spawn(CHROME, ['--headless=new', '--no-sandbox', `--user-data-dir=${join(W, name)}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--password-store=basic',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--disable-features=WebRtcHideLocalIpsWithMdns,DisableLoadExtensionCommandLineSwitch', '--allow-loopback-in-peer-connection',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--silent-debugger-extension-api', ...args], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  procs.push(p); let buf = ''; p.stderr.on('data', (d) => { buf += d; const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(buf); if (m) ok(Number(m[1])); buf = buf.slice(-4000); });
  p.on('exit', (c) => no(new Error(`${name} browser exited (${c}): ${buf.slice(-300)}`)));
});
const targets = async (port) => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const open = async (port, url) => (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
const close = (port, id) => fetch(`http://127.0.0.1:${port}/json/close/${id}`).catch(() => {});
const evalIn = (ws, expression, ms) => new Promise((ok, no) => {
  const w = new WebSocket(ws), t = setTimeout(() => { w.close(); no(new Error('no answer in ' + ms + ' ms')); }, ms);
  w.onopen = () => w.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id !== 1) return; clearTimeout(t); w.close(); m.result?.exceptionDetails ? no(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300))) : ok(m.result?.result?.value); };
  w.onerror = () => { clearTimeout(t); no(new Error('socket error')); };
});
let page = null, vport;
const msg = async (m, ms = 30000) => { const r = JSON.parse(await evalIn(page, `chrome.runtime.sendMessage(${JSON.stringify(m)}).then((r)=>JSON.stringify(r??null))`, ms)); if (r?.error) throw new Error(r.error); return r?.result ?? r; };
const sql = async (s, ms) => (await msg({ type: 'db:query', sql: s, params: [] }, ms)).rows || [];

// ---- a signed test app that captures the test site ----
const app = join(W, 'app'); execFileSync('git', ['init', '-q', '-b', 'master', app]);
writeFileSync(join(app, 'manifest.json'), JSON.stringify({ scraperId: 'captest', engineApi: 1, name: 'Capture test', description: 'test', tablePrefix: 'captest_', collector: { file: 'content/index.js' }, match: { hosts: ['*://127.0.0.1/*'], opRules: [{ match: '/api/item\\?', op: 'CapItem' }] } }));
mkdirSync(join(app, 'content')); writeFileSync(join(app, 'content/index.js'), '(() => {})();\n');
const git = (...a) => execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', ...signArgs('t'), ...a], { encoding: 'utf8' }).trim();
git('add', '-A'); git('commit', '-q', '-m', 'app');
// A history as long as a real app's: what the 12-16 outage was made of is one lookup per commit, per app, per catalog.
for (let i = 1; i < COMMITS; i++) git('commit', '-q', '--allow-empty', '-m', `rev ${i}`);
const head = git('rev-parse', 'HEAD');
const kinds = new Map(execFileSync('git', ['-C', app, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)'], { encoding: 'utf8' }).trim().split('\n').map((l) => l.split(' ')));
const objects = [...kinds].map(([sha, type]) => ({ sha, type, hex: readFileSync(join(app, '.git/objects', sha.slice(0, 2), sha.slice(2))).toString('hex') }));

// ---- start ----
const t0 = Date.now(), log = (...a) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s]`, ...a);
vport = await launch('victim', [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`, 'about:blank']);
let id = null; for (let i = 0; i < 60 && !id; i++) { await sleep(500); id = (await targets(vport)).find((t) => /^chrome-extension:.*\/src\/(offscreen|background)\//.test(t.url))?.url.split('/')[2]; }
if (!id) throw new Error('the extension did not load');
// Chrome's "Allow User Scripts" switch: without it the extension registers no app, so nothing is captured. The
// background script looks at it only when it starts, hence the reload.
{ const t = await open(vport, 'chrome://extensions/'); await sleep(1500);
  await evalIn(t.webSocketDebuggerUrl, `chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${id}', userScriptsAccess: true }))`, 10000).catch((e) => log('user scripts switch:', e.message));
  await sleep(1000); await close(vport, t.id);
  const h = await open(vport, `chrome-extension://${id}/src/dashboard-host/host.html`); await sleep(1500); await evalIn(h.webSocketDebuggerUrl, 'void chrome.runtime.reload()', 3000).catch(() => {}); await sleep(3000); }
for (let i = 0; ; i++) {   // the reload closed the extension's page: open a new one until the database answers
  const t = await open(vport, `chrome-extension://${id}/src/dashboard-host/host.html`); page = t.webSocketDebuggerUrl; await sleep(2000);
  try { await sql('SELECT 1 FROM r LIMIT 1', 5000); break; } catch (e) { if (i > 6) throw e; await close(vport, t.id); }
}
const secret = randomBytes(16).toString('hex');
for (const [k, v] of [['p2p_trust_secrets', JSON.stringify([{ label: 'test', secret }])], ['p2p_display_name', 'victim']]) await msg({ type: 'db:exec', sql: `INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, params: [k, v] });
for (let i = 0; i < APPS; i++) { const slug = i ? `hx${i}` : 'captest';   // the names the hostile peer advertises
  await msg({ type: 'scraper:import-bundle', bundle: { scraperId: slug, slug, tablePrefix: slug + '_', head, objects, refs: [{ ref: 'refs/heads/master', sha: head }, { ref: 'HEAD', sha: 'ref: refs/heads/master' }] } }, 60000); }
await msg({ type: 'scraper:enable', slug: 'captest' }, 60000);
for (let i = 0; ; i++) { try { await msg({ type: 'p2p:connect' }, 60000); break; } catch (e) { if (i > 30) throw e; await sleep(1000); } }
// The background script's console, shown when start-up fails.
const swLog = [];
{ const t = (await targets(vport)).find((x) => x.type === 'service_worker' && x.url.includes(id));
  if (t) { const w = new WebSocket(t.webSocketDebuggerUrl); w.onopen = () => w.send(JSON.stringify({ id: 1, method: 'Runtime.enable' }));
    w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.method === 'Runtime.consoleAPICalled') swLog.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 260)); if (m.method === 'Runtime.exceptionThrown') swLog.push('EXC ' + JSON.stringify(m.params.exceptionDetails.exception?.description || '').slice(0, 300)); }; } }
// The engine registers a new app on a one-minute timer: fire it now instead of waiting.
const nudge = () => evalIn(page, `chrome.alarms.create('register-collectors', { when: Date.now() + 200, periodInMinutes: 1 })`, 5000).catch(() => {});
await nudge(); await sleep(3000);
let tab = await open(vport, site + '/site');
const stored = async () => Number((await sql(`SELECT COUNT(*) AS n FROM r WHERE op = 'CapItem'`, 20000))[0].n);
let n = 0; for (let i = 0; i < 30 && !n; i++) { await sleep(1000); n = await stored().catch(() => 0); if (!n && i % 6 === 5) { await nudge(); await close(vport, tab.id); tab = await open(vport, site + '/site'); } }
if (!n) {
  const show = async (what, f) => { try { log(what, JSON.stringify(await f()).slice(0, 700)); } catch (e) { log(what, 'ERR', e.message); } };
  await show('app', () => sql(`SELECT id, enabled, installed_sha FROM scraper`));
  await show('runtimes', async () => (await msg({ type: 'scraper:runtimes' })).runtimes.map((r) => [r.slug, r.manifest?.capture?.hostPattern]));
  await show('tabs', async () => JSON.parse(await evalIn(page, `(async()=>JSON.stringify({dbg:(await chrome.debugger.getTargets()).filter(t=>t.type==='page').map(t=>[t.url.slice(0,60),t.attached]),dev:!!chrome.userScripts}))()`, 8000)));
  await show('log', () => sql(`SELECT source, level, substr(msg,1,140) AS m FROM app_log ORDER BY id DESC LIMIT 12`));
  await show('attach', async () => JSON.parse(await evalIn(page, `(async()=>{ const o={}; const ts=await chrome.tabs.query({}); const t=ts.find(x=>/\\/site/.test(x.url||'')); o.tab=t&&[t.id,t.url]; o.scripts=(await chrome.userScripts.getScripts()).map(x=>[x.id,x.matches]); o.alarms=(await chrome.alarms.getAll()).map(a=>a.name); try{ await chrome.debugger.attach({tabId:t.id},'1.3'); o.attach='ok'; }catch(e){o.attach=e.message} return JSON.stringify(o)})()`, 8000)));
  await show('sw', async () => { const t = (await targets(vport)).find((x) => x.type === 'service_worker' && x.url.includes(id)); return t ? evalIn(t.webSocketDebuggerUrl, 'JSON.stringify([typeof chrome.debugger, globalThis.captureMapSizes && globalThis.captureMapSizes()])', 8000) : 'no service worker target'; });
  for (const l of swLog.slice(-40)) console.log('   sw:', l);
  await show('asked', async () => asked);
  throw new Error('the test site is not being captured');
}
log(`extension up, capturing the test site (relay events ${relay.stats.events})`);
const aport = await launch('attacker', ['about:blank']);

// One phase: capture stored vs requested, and the slowest answer to a trivial query, while the attack runs.
// Rows still queued when the attack ends count as late, not lost: they get 10 s to arrive.
async function phase(label, paths = []) {
  for (const k in seen) delete seen[k];
  const tabs = []; for (const p of paths) tabs.push(await open(aport, site + p));
  if (tabs.length) for (let i = 0; i < 40 && !seen.joined; i++) await sleep(500);
  let s0 = null; for (let i = 0; i < 5 && s0 == null; i++) s0 = await stored().catch(() => null);   // unanswered: ask again
  const a0 = asked; const end = Date.now() + SECS * 1000; let worst = 0, dead = 0;
  while (Date.now() < end) { const t = Date.now(); try { await sql('SELECT 1 AS x', 10000); } catch { dead++; } worst = Math.max(worst, Date.now() - t); await sleep(500); }
  const a1 = asked, t1 = Date.now(), s1 = await stored().catch(() => null);
  for (const t of tabs) await close(aport, t.id);
  let s2 = s1; while (s0 != null && (s2 ?? 0) - s0 < a1 - a0 && Date.now() - t1 < 10000) { await sleep(500); s2 = await stored().catch(() => s2); }
  const n = a1 - a0, got = Math.min(n, (s2 ?? 0) - (s0 ?? 0));
  return { label, rate: s0 == null || s2 == null ? 0 : got / n, text: s0 == null || s2 == null ? `the database did not answer the count (${n} requested)` : `${got} of ${n} stored${s1 != null && n - (s1 - s0) > 4 ? ` (${n - (s1 - s0)} of them late)` : ''}`, worst, dead, seen: { ...seen } };
}
// --busy P: a database already in use P% of the time by other work, as on a real install (the 12-16 one was).
const BUSY = Number(arg('busy', 40));
if (BUSY) (async () => { let k = 60000; for (;;) { const t = Date.now(); await sql(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${k}) SELECT SUM(x * x % 7) AS s FROM c`, 60000).catch(() => {}); const ms = Date.now() - t; if (ms < 200) k *= 2; await sleep(Math.min(ms, 400) * (100 - BUSY) / BUSY); } })();
if (BUSY) await sleep(3000);
const base = await phase('quiet'); log(`quiet: ${base.text}, slowest query ${base.worst} ms`);
// Where the time went: the slowest database work and the P2P guard's refusals during the phase.
const why = async (since) => { try {
  const slow = await sql(`SELECT kind, COUNT(*) AS n, MAX(duration_ms) AS worst, substr(sql_head, 1, 70) AS q FROM slow_op_log WHERE ts >= '${since}' GROUP BY kind, q ORDER BY worst DESC LIMIT 4`, 30000);
  const lines = await sql(`SELECT level, COUNT(*) AS n, substr(msg, 1, 90) AS m FROM log WHERE ts >= '${since}' AND source = 'p2p' GROUP BY m ORDER BY n DESC LIMIT 8`, 30000);
  for (const r of [...slow, ...lines]) log('     ', JSON.stringify(r)); } catch (e) { log('      no detail:', e.message); } };
// --profile: which code keeps the offscreen page (P2P, and the door to the database), the background script and the
// database worker busy during an attack. Prints each one's busy share and its costliest functions, callees included.
const profile = async () => { const stops = [];
  const bws = (await (await fetch(`http://127.0.0.1:${vport}/json/version`)).json()).webSocketDebuggerUrl, w = new WebSocket(bws); await new Promise((r) => { w.onopen = r; });
  let seq = 0; const wait = new Map(); const call = (method, params = {}, sessionId) => new Promise((ok) => { const id = ++seq; wait.set(id, ok); w.send(JSON.stringify({ id, method, params, sessionId })); });
  const kids = []; w.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)?.(m.result || {}); wait.delete(m.id); } else if (m.method === 'Target.attachedToTarget') kids.push(m.params); };
  for (const t of (await call('Target.getTargets')).targetInfos.filter((x) => x.url.includes(id) && /offscreen|background/.test(x.url))) { const { sessionId } = await call('Target.attachToTarget', { targetId: t.targetId, flatten: true }); if (sessionId) stops.push([t.url.split('/').pop(), sessionId]); if (sessionId && /offscreen/.test(t.url)) await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId); }
  await sleep(500); for (const k of kids) if (!stops.some((x) => x[1] === k.sessionId) && k.targetInfo.type === 'worker') stops.push(['worker ' + k.targetInfo.url.split('/').pop(), k.sessionId]);
  for (const [, s] of stops) { await call('Profiler.enable', {}, s); await call('Profiler.setSamplingInterval', { interval: 1000 }, s); await call('Profiler.start', {}, s); }
  return async () => { for (const [name, s] of stops) { const { profile: p } = await call('Profiler.stop', {}, s); if (!p) { log('      no profile', name); continue; }
    const by = new Map(p.nodes.map((n) => [n.id, n])), up = new Map(); for (const n of p.nodes) for (const c of n.children || []) up.set(c, n.id);
    const self = new Map(); p.samples.forEach((x, i) => self.set(x, (self.get(x) || 0) + (p.timeDeltas[i] || 0)));
    const nm = (n) => { const c = n.callFrame; return `${c.functionName || '(anon)'} ${c.url.split('/').pop()}:${c.lineNumber + 1}:${c.columnNumber}`; };
    const tot = new Map(), own = new Map(); let busy = 0; for (const [x, us] of self) { const n = by.get(x); if (/^\((idle|program|root)\)$/.test(n.callFrame.functionName)) continue; busy += us; own.set(nm(n), (own.get(nm(n)) || 0) + us); const done = new Set(); for (let k = x; k; k = up.get(k)) { const q = nm(by.get(k)); if (!done.has(q)) { done.add(q); tot.set(q, (tot.get(q) || 0) + us); } } }
    const top = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${Math.round(v / 1000)}ms ${k}`).join('\n            ');
    log(`      ${name}: busy ${Math.round(100 * busy / (p.endTime - p.startTime))}% of ${Math.round((p.endTime - p.startTime) / 1e6)}s\n      own   ${top(own)}\n      total ${top(tot)}`); } w.close(); }; };
let fail = base.rate < 0.8 ? 1 : 0; if (fail) log('FAIL the quiet rate itself is too low to judge');
const all = ['disc', 'pub'].flatMap((r) => ['storm', 'reconnect', 'flood', 'giant', 'silent', 'requests', 'garbage', 'crowd'].map((m) => `${m}/${r}`));
// The app cards of a stranger's apps (#37/10): asked for, cleaned, and shown on the gallery next to nothing else of theirs.
if (ONLY.includes('cards/pub')) {
  const q = '/attack?' + new URLSearchParams({ mode: 'cards', room: 'pub', secret, name: 'stranger', relays: RELAYS.map((_, i) => `${relayUrl}/relay/${i}`).join(',') });
  const t = await open(aport, site + q); let offered = [];
  for (let i = 0; i < 60 && !offered.some((a) => a.icon); i++) { await sleep(1000); offered = (await msg({ type: 'scraper:gallery' }).catch(() => ({}))).apps?.filter((a) => a.offered) || []; }
  await close(aport, t.id);
  const a = offered.find((x) => x.slug === 'offered-a'), b = offered.find((x) => x.slug === 'offered-b');
  const ok = a?.name === 'Offered A' && a.gallery.tagline === 'What it does' && a.icon?.startsWith('data:image/png') && a.domains.join() === 'example.com' && a.cardFrom === 'stranger' && a.cardTrusted === false
    && b?.name === 'B <b>x</b>' && b.icon === null && offered.length === 2 && seen.cardask === 1;
  if (!ok) fail++; log(`${ok ? 'ok  ' : 'FAIL'} cards/pub: ${JSON.stringify(offered.map((x) => [x.slug, x.name, !!x.icon, x.domains, x.cardFrom, x.cardTrusted]))} asks ${seen.cardask}`);
}
for (const c of all.filter((x) => !ONLY.length || ONLY.includes(x))) {
  const [mode, room] = c.split('/');
  const at = (m, name) => '/attack?' + new URLSearchParams({ mode: m, room, secret, name, relays: RELAYS.map((_, i) => `${relayUrl}/relay/${i}`).join(',') });
  // storm = the 12-16 outage replayed: one name, ~5 new connections a second, always the same offers
  const since = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const stop = process.argv.includes('--profile') ? await profile() : null;
  const p = await phase(c, mode === 'crowd' ? Array.from({ length: 10 }, (_, i) => at('flood', 'crowd' + i))
    : mode === 'storm' ? Array.from({ length: 15 }, () => at('storm', 'trusted-dev'))
    : [at(mode, 'trusted-dev')]);
  const ok = p.seen.joined && p.rate >= base.rate * 0.9 && !p.dead; if (!ok) fail++;
  log(`${ok ? 'ok  ' : 'FAIL'} ${c}: ${p.text}, slowest query ${p.worst} ms${p.dead ? `, ${p.dead} unanswered` : ''}; attacker ${JSON.stringify(p.seen)}${p.seen.joined ? '' : ' NEVER CONNECTED, nothing was tested'}`);
  if (stop) await stop();
  if (!ok || process.argv.includes('--why')) await why(since);
}
for (const r of await msg({ type: 'p2p:get-state' }).then((s) => (s?.state || s)?.peerCost || []).catch(() => [])) log('cost', JSON.stringify(r).slice(0, 260));
log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
