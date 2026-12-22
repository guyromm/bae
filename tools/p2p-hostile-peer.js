// The hostile peer of tools/test-p2p-hostile.mjs: a page in its own browser that joins the test instance's rooms and
// misbehaves in one way (the mode). Every page load is a new throwaway peer id. Settings come in the address.
import { joinRoom, selfId } from 'trystero/nostr';
const q = new URLSearchParams(location.search);
const mode = q.get('mode'), relays = q.get('relays').split(','), secret = q.get('secret'), kind = q.get('room'), name = q.get('name') || 'hostile';
const base = { appId: 'yad2-snap-v1', relayConfig: { urls: relays }, rtcConfig: { iceServers: [] } };
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const rid = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, '0')).join('');
const report = (what) => fetch(`/report?what=${what}&mode=${mode}&id=${selfId.slice(0, 6)}`).catch(() => {});
// `n` apps, each with a head nobody has seen: every one makes the receiver look it up.
// storm: the heads never change (an honest peer's), only the peer ids do.
const headOf = (i) => mode === 'storm' ? (i + 1).toString(16).padStart(40, 'a') : rid();
const catalog = (n, extra = {}) => ({ displayName: name, scrapers: Array.from({ length: n }, (_, i) => ({ slug: i ? `hx${i}` : 'captest', id: i ? `hx${i}` : 'captest', scraperId: i ? `hx${i}` : 'captest', head: headOf(i), enabled: true })), ...extra });

async function main() {
  let room, trust;
  if (kind === 'pub') room = joinRoom(base, 'code-v1-public');
  else {
    room = joinRoom({ ...base, password: await hex('yad2-rooms-key-v2:' + secret) }, `disc-v2-${(await hex('yad2-rooms-name-v2:' + secret)).slice(0, 12)}`);
    trust = joinRoom({ ...base, appId: base.appId + '-trust', password: secret }, 'trust-v1-' + (await hex('yad2-trust-v1:' + secret)).slice(0, 24));
    trust.onPeerJoin = () => report('trusted');
  }
  const act = Object.fromEntries(['engine', 'reqbundle', 'sendbundle', 'reqgraph', 'sendgraph', 'reqlogs', 'sendlogs'].filter((t) => kind !== 'pub' || !/logs/.test(t)).map((t) => [t, room.makeAction(t)]));
  if (mode === 'cards') {   // not an attack: a stranger offering apps, answering the ask for their cards (#37/10); one answer is bad
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const ask = room.makeAction('reqcard'), give = room.makeAction('sendcard');
    ask.onMessage = (m, ctx) => { report('cardask'); give.send({ cards: [...m.slugs.map((slug) => ({ slug, head: headOf(0), name: slug === 'offered-a' ? 'Offered A' : 'B\u202e<b>x</b>', tagline: 'What it does', description: 'Longer text', category: 'News', domains: ['example.com', 'not a domain'], icon: slug === 'offered-a' ? png : 'data:image/svg+xml;base64,AAAA' })), { slug: 'never-asked', name: 'x' }] }, { target: ctx.peerId }); };
    room.onPeerJoin = (peer) => { report('joined'); act.engine.send({ displayName: name, cards: 1, scrapers: ['offered-a', 'offered-b', 'captest'].map((slug) => ({ slug, id: slug, scraperId: slug, head: headOf(0), enabled: true })) }, { target: peer }); };
    return;
  }
  act.reqbundle.onMessage = () => report('asked');   // never answered
  let started = false;
  room.onPeerJoin = (peer) => {
    report('joined');
    const send = (t, m) => { try { Promise.resolve(act[t]?.send(m, { target: peer })).catch(() => {}); report('sent'); } catch {} };
    send('engine', catalog(40));
    if (started) return; started = true;
    if (mode === 'silent') setInterval(() => send('engine', catalog(40)), 5000);            // offers updates, never delivers one
    if (mode === 'flood') setInterval(() => send('engine', catalog(40)), 200);               // the 12-16 rate, every catalog different
    if (mode === 'giant') { let i = 0; setInterval(() => send('engine', catalog(i++ % 2 ? 500 : 20000)), 1000); }   // the largest allowed, then far over it
    if (mode === 'requests') setInterval(() => { for (const s of ['captest', 'engine', rid()]) { send('reqbundle', { slug: s, v: 2, have: [rid()] }); send('reqgraph', { slug: s, reqId: rid() }); } send('reqlogs', { sinceId: 0, limit: 5000 }); }, 150);
    if (mode === 'garbage') {
      const junk = [null, 7, 'x'.repeat(200000), [], [[[]]], { scrapers: 'no' }, { slug: { a: 1 } }, { slug: "a'; DROP TABLE r; --", v: 'x', have: 3 }, { displayName: 'y'.repeat(9999) }, { scrapers: [null, 5] },
        { slug: 'captest', scraperId: '../x', head: 'zz', objects: [{ sha: 5, hex: {} }], refs: [{ ref: 'HEAD', sha: 'ref: ../../x' }] }, { slug: 'captest', v: 2, part: -1, parts: 1e9 }, { reqId: {}, graph: 1 }];
      let i = 0; setInterval(() => { for (const t of Object.keys(act)) send(t, junk[i++ % junk.length]); }, 100);
    }
  };
  if (mode === 'reconnect' || mode === 'storm') setTimeout(() => location.reload(), 3000);   // the 12-16 outage: a new id each time, a catalog on every join
}
main();
