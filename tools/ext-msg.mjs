#!/usr/bin/env node
// ext-msg.mjs — send ONE chrome.runtime message to the extension from a real page context
// (the dashboard host page), print the JSON result. Used for recovery/ops when db.mjs (db:query
// only) is not enough. Opens/uses the host page — a legit sender, unlike the SW/offscreen which
// cannot sendMessage to their own listener.
//   node tools/ext-msg.mjs '<json-message>'
//   e.g. node tools/ext-msg.mjs '{"type":"scraper:enable","slug":"facebook"}'
import WebSocket from 'ws';
import { readFileSync } from 'node:fs';
const PORT = process.env.CDP_PORT || '9223';
// Message comes from argv[2], or from STDIN when argv[2] is '-' or absent (large batches exceed
// ARG_MAX as a CLI arg — a multi-MB ingest batch MUST come via stdin, or spawn silently truncates).
let MSG = process.argv[2];
if (!MSG || MSG === '-') { MSG = readFileSync(0, 'utf8'); }
if (!MSG) { console.error('usage: ext-msg.mjs \'<json-message>\'  (or pipe JSON via stdin)'); process.exit(1); }
JSON.parse(MSG); // validate

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
let host = list.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
// A tab this tool opened is closed again before it exits (12-18): p2p-heal (via p2p-present.mjs) left a dashboard tab
// in the collector's Chrome after every restart, and a dashboard tab there polls the one DB connection capture uses.
let createdId = null;
const closeCreated = async () => { if (createdId) { try { await fetch(`http://127.0.0.1:${PORT}/json/close/${createdId}`); } catch { /* Chrome gone */ } } };
if (!host) {
  // open it
  const ext = list.find(t => (t.url || '').startsWith('chrome-extension://'));
  if (!ext) { console.error('no extension found'); process.exit(1); }
  const extid = new URL(ext.url).host;
  const bws = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
  const b = new WebSocket(bws); await new Promise(r => b.on('open', r));
  b.on('message', d => { try { const m = JSON.parse(d.toString()); if (m.id === 1 && m.result?.targetId) createdId = m.result.targetId; } catch {} });
  b.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: `chrome-extension://${extid}/src/dashboard-host/host.html#/?scope=engine&tab=config` } }));
  await new Promise(r => setTimeout(r, 3000)); b.close();
  const l2 = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  host = (createdId && l2.find(t => t.id === createdId && t.webSocketDebuggerUrl)) || l2.find(t => (t.url || '').includes('dashboard-host/host') && t.webSocketDebuggerUrl);
  if (!host) { console.error('could not open host page'); await closeCreated(); process.exit(1); }
}
const ws = new WebSocket(host.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0; const pend = new Map();
ws.on('message', d => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const cdp = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise(r => ws.on('open', r));
const expr = `(async()=>{try{const r=await chrome.runtime.sendMessage(${MSG});return JSON.stringify(r);}catch(e){return JSON.stringify({error:String(e&&e.message||e)});}})()`;
const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
// EXT_MSG_FULL=1: print the whole reply (callers that parse it, e.g. tools/p2p-present.mjs); default stays capped for humans.
console.log(res.result?.value ?? (process.env.EXT_MSG_FULL === '1' ? JSON.stringify(res.result || res) : JSON.stringify(res.result || res).slice(0, 500)));
ws.close();
await closeCreated();
process.exit(0);
