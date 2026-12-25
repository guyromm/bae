// More than 64 rooms on one connection (#393/10): the real Trystero shared-peer code, as shipped and with our patch, old and
// new builds against each other. Run: node tools/test-p2p-many-rooms.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyManyRooms } from './trystero-many-rooms.mjs';
const dir = join(dirname(createRequire(import.meta.url).resolve('trystero/package.json')), '..', '@trystero-p2p', 'core', 'dist');
const src = readFileSync(join(dir, 'shared-peer.mjs'), 'utf8');
const load = async (code) => (await import('data:text/javascript;base64,' + Buffer.from(code.replace(/from "\.\//g, `from "${pathToFileURL(dir)}/`).replace(/\/\/# sourceMappingURL.*/, '')).toString('base64'))).SharedPeerManager;
const Old = await load(src), New = await load(applyManyRooms(src));
console.warn = () => {}; globalThis.__p2pPeerDropped = (r) => { dropped = r; }; let dropped = '';
let pass = 0, fail = 0; const t = (n, ok, got) => { if (ok) pass++; else { fail++; console.log(`FAIL ${n}: ${got}`); } };
const tick = () => new Promise((r) => setTimeout(r, 20));
// Two managers joined by a fake connection; each room is attached when the other side is known to be in it.
async function pair(A, B, roomsA, roomsB, lateA = []) {
  const side = (M, rooms) => { const m = new M(), at = new Set(), mem = {}; const join = (r) => { mem[r] = m.registerRoom('app', r, Promise.resolve('tok-' + r), { active: true, onPeer: (p) => { at.add(r); p.setHandlers({ data() {}, close() { at.delete(r); } }); }, onDetach: () => at.delete(r) }); }; rooms.forEach(join); return { m, at, mem, join }; };
  const a = side(A, roomsA), b = side(B, roomsB); await tick();
  const peer = () => ({ isDead: false, connection: {}, channel: { readyState: 'open' }, setHandlers(h) { this.h = h; }, sendData(d) { if (this.other.isDead) return; const c = d.slice().buffer; queueMicrotask(() => this.other.h?.data(c)); }, destroy() { if (this.isDead) return; this.isDead = true; queueMicrotask(() => { this.other.isDead = true; this.other.h?.close(); }); } });
  const pa = peer(), pb = peer(); pa.other = pb; pb.other = pa;
  const shared = roomsA.find((r) => roomsB.includes(r)); a.mem[shared].connect('B', pa, 1e6); b.mem[shared].connect('A', pb, 1e6); await tick();
  lateA.forEach(a.join); await tick();
  return { alive: !pa.isDead && !pb.isDead, a: a.at.size, b: b.at.size, x: a, y: b };
}
const R = (n, p = 'r') => Array.from({ length: n }, (_, i) => p + i);
let r = await pair(Old, Old, R(65), R(3)); t('as shipped, 65 rooms cut the connection (the outage)', !r.alive, JSON.stringify(r.alive));
r = await pair(Old, Old, R(64), R(3)); t('as shipped, 64 rooms hold', r.alive && r.a === 3, r.a);
r = await pair(New, New, R(100), R(100)); t('new-new: 100 shared rooms all attached', r.alive && r.a === 100 && r.b === 100, `${r.alive} ${r.a} ${r.b}`);
r = await pair(New, Old, R(100), R(3)); t('new-old: an old small install keeps its rooms', r.alive && r.a === 3 && r.b === 3, `${r.alive} ${r.a} ${r.b}`);
r = await pair(New, Old, R(100), R(100).slice(-6).concat('r0')); t('new-old: rooms past the first 40 are answered', r.alive && r.a === 7 && r.b === 7, `${r.alive} ${r.a} ${r.b}`);
r = await pair(Old, New, R(3), R(100)); t('old-new: the same the other way round', r.alive && r.a === 3 && r.b === 3, `${r.alive} ${r.a} ${r.b}`);
r = await pair(New, Old, R(100), R(64)); t('new-old: 64 shared rooms, the connection holds', r.alive && r.b >= 60, `${r.alive} ${r.a} ${r.b}`);
r = await pair(New, New, R(60), R(100), R(100).slice(60)); t('rooms joined later attach too', r.alive && r.a === 100 && r.b === 100, `${r.alive} ${r.a} ${r.b}`);
r.x.mem.r99.leave(); await tick(); t('a room left is detached on both sides', r.a - 1 === r.x.at.size && r.y.at.size === 99, `${r.x.at.size} ${r.y.at.size}`);
r = await pair(New, New, R(3), R(1100)); t('more than 1024 rooms is still refused, and says why', !r.alive && /too many/.test(dropped), `${r.alive} ${dropped}`);
console.log(`${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
