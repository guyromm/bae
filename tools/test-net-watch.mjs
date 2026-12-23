// net-watch.js: an attached tab with network events off gets them back (#1223). node tools/test-net-watch.mjs
import { createNetWatch } from '../src/background/net-watch.js';
let fail = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fail++; };
const make = ({ enableFails = 0, dead = false } = {}) => {
  const o = { t: 0, sent: [], repairs: [], failures: [] };
  o.w = createNetWatch({ now: () => o.t, onRepair: (id, ms) => o.repairs.push([id, ms]), onEnableFailed: (id, e) => o.failures.push(e),
    send: async (id, m) => { o.sent.push(m); if (dead) throw new Error('detached'); if (m === 'Network.enable' && enableFails-- > 0) throw new Error('navigated'); } });
  return o;
};
const N = 'Network.enable', count = (o) => o.sent.filter((m) => m === N).length;
let o = make(); await o.w.attached(1); o.t = 1000; o.w.event(1);
for (let i = 0; i < 5; i++) { o.t += 20000; o.w.event(1); await o.w.ping(1); }
ok(count(o) === 1 && !o.repairs.length, 'a busy tab is enabled once and never again');
o = make({ enableFails: 1 }); await o.w.attached(1);
ok(o.failures.length === 1, 'a failed enable is reported, not thrown');
for (o.t = 20000; o.t <= 60000; o.t += 20000) await o.w.ping(1);
ok(count(o) === 2, 'and tried again after a minute of silence'); o.t = 61000; o.w.event(1); o.w.event(1);
ok(o.repairs.length === 1 && o.repairs[0][1] === 61000, 'the first event after it is reported once');
o = make(); await o.w.attached(1); o.t = 60000; await o.w.ping(1);
ok(count(o) === 2, 'enable answered ok but no event ever came: enabled again');
o = make(); await o.w.attached(1); o.t = 1000; o.w.event(1); o.t = 90000; await o.w.ping(1); o.t = 91000; o.w.event(1);
ok(count(o) === 2 && !o.repairs.length, 'an idle tab that had worked is enabled again without a false report');
o = make({ enableFails: 99 }); await o.w.attached(1); for (o.t = 60000; o.t < 200000; o.t += 20000) await o.w.ping(1);
ok(o.failures.length === 1, 'a lasting failure is reported once, not on every ping');
o = make({ dead: true }); await o.w.attached(1); ok(await o.w.ping(1).then(() => false, () => true), 'a dead session rejects, so the tab is dropped');
o = make(); await o.w.attached(1); o.w.gone(1); o.w.event(1); o.t = 90000; await o.w.ping(1); ok(count(o) === 1, 'a closed tab is forgotten');
process.exit(fail ? 1 : 0);
