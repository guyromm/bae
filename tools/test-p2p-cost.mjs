// Tests for src/shared/p2p-cost.js (#1102 item 6). Run: node tools/test-p2p-cost.mjs
import { createCost, sizeOf } from '../src/shared/p2p-cost.js';

let pass = 0, fail = 0;
const t = (name, got, want) => { if (got === want) pass++; else { fail++; console.log(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } };
const clockAt = () => { let now = 1_000_000_000; const c = () => now; c.add = (ms) => { now += ms; }; return c; };

{ // sums over the hour, sorted by handler time, share of the hour
  const c = clockAt(); const k = createCost(c);
  for (let i = 0; i < 60; i++) { if (i) c.add(60_000); k.inbound('fp:a', 'peer-a', 1000, 600); k.inbound('fp:b', 'peer-b', 10, 5); }
  k.outbound('fp:b', 'peer-b', 5000);
  const h = k.hour();
  t('two identities', h.length, 2);
  t('heaviest first', h[0].identity, 'fp:a');
  t('msgs', h[0].msgs, 60);
  t('bytes in', h[0].bytesIn, 60000);
  t('ms', h[0].ms, 36000);
  t('share 1%', h[0].sharePct, 1);
  t('bytes out', h[1].bytesOut, 5000);
  t('label', h[1].label, 'peer-b');
}
{ // the hour rolls: an hour later the old minutes are gone
  const c = clockAt(); const k = createCost(c);
  k.inbound('x', 'x', 1, 1_000_000);
  t('heavy now', k.hour()[0].sharePct, 27.8);
  c.add(61 * 60_000);
  k.inbound('x', 'x', 1, 0);
  t('rolled off', k.hour()[0].ms, 0);
}
{ // a peer over 20%: 15 min of handler time in the hour
  const c = clockAt(); const k = createCost(c);
  for (let i = 0; i < 30; i++) { k.inbound('fp:h', 'h', 100, 30_000); c.add(60_000); }
  t('over the alarm line', k.hour()[0].sharePct >= 20, true);
}
{ // memory: idle identities pruned after a day
  const c = clockAt(); const k = createCost(c);
  k.inbound('old', 'old', 1, 1); c.add(25 * 3600_000); k.inbound('new', 'new', 1, 1); k.prune();
  t('pruned', k.hour().map((x) => x.identity).join(), 'new');
}
t('size string', sizeOf('abc'), 3);
t('size bin', sizeOf(new Uint8Array(7)), 7);
t('size obj', sizeOf({ a: 1 }), 7);
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
