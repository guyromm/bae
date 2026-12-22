// A minimal private nostr relay for P2P tests (tools/test-p2p-hostile.mjs): events are matched against subscriptions and
// passed on, nothing is stored. Any other websocket path (the BitTorrent trackers' announces) is accepted and ignored.
import { WebSocketServer } from 'ws';

const matches = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey)) && (!f.ids || f.ids.includes(e.id))
  && (!f.since || e.created_at >= f.since) && Object.entries(f).every(([k, v]) => k[0] !== '#' || e.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])));

export function startRelay(port = 0) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port }); const stats = { events: 0, delivered: 0 };
    wss.on('connection', (ws, req) => {
      if (!req.url.startsWith('/relay')) return;
      ws.subs = new Map();
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m[0] === 'REQ') { ws.subs.set(m[1], m.slice(2)); ws.send(JSON.stringify(['EOSE', m[1]])); }
        else if (m[0] === 'CLOSE') ws.subs.delete(m[1]);
        else if (m[0] === 'EVENT') {
          stats.events++; ws.send(JSON.stringify(['OK', m[1].id, true, '']));
          for (const c of wss.clients) if (c.readyState === 1) for (const [id, fs] of c.subs || []) if (fs.some((f) => matches(f, m[1]))) { stats.delivered++; c.send(JSON.stringify(['EVENT', id, m[1]])); }
        }
      });
    });
    wss.on('listening', () => resolve({ port: wss.address().port, stats, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } }));
  });
}
