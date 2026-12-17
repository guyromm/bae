// Tests for src/shared/p2p-budget.js (#1102 item 2). Run: node tools/test-p2p-budget.mjs
import { createBudget } from '../src/shared/p2p-budget.js';

let pass = 0, fail = 0;
const t = (name, got, want) => { if (got === want) pass++; else { fail++; console.log(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } };
const clockAt = () => { let now = 1_000_000; const c = () => now; c.add = (ms) => { now += ms; }; return c; };

{ // honest peer: a catalog every 30 s for an hour is never refused
  const c = clockAt(); const b = createBudget(undefined, c); let refused = 0;
  for (let i = 0; i < 120; i++) { if (!b.allow('peer:a', 'disc', 'engine').ok) refused++; c.add(30_000); }
  t('honest catalogs pass', refused, 0);
}
{ // the 12-16 flood: 5 catalogs/s from one name → 12 per minute pass, then a penalty
  const c = clockAt(); const b = createBudget(undefined, c); let ok = 0, pen = 0;
  for (let i = 0; i < 300; i++) { const r = b.allow('peer:flood', 'disc', 'engine'); if (r.ok) ok++; if (r.newlyPenalised) pen++; c.add(200); }
  t('flood: at most 60 in the first minute', ok <= 60, true);
  t('flood: penalised', pen >= 1, true);
  const s = b.stats().find((x) => x.identity === 'peer:flood');
  t('flood: counted', s.refused > 200, true);
}
{ // penalty grows and an hour of quiet forgives
  const c = clockAt(); const b = createBudget({ refuseStrikes: 3 }, c);
  const flood = () => { for (let i = 0; i < 100; i++) { b.allow('x', 'r', 'engine'); c.add(10); } };
  flood(); const p1 = b.stats()[0].ignoredForS;
  c.add(61_000); flood(); const p2 = b.stats()[0].ignoredForS;
  t('penalty doubles', p2 > p1, true);
  c.add(3 * 3600_000); t('quiet hour forgives', b.allow('x', 'r', 'engine').ok, true);
}
{ // a crowd of throwaway names cannot pass the room cap
  const c = clockAt(); const b = createBudget(undefined, c); let ok = 0;
  for (let i = 0; i < 1000; i++) { if (b.allow(`peer:n${i}`, 'disc', 'engine').ok) ok++; c.add(10); }
  t('room cap holds against new names', ok, 300);
}
{ // the public identity gets half, other actions are independent
  const c = clockAt(); const b = createBudget(undefined, c); let ok = 0;
  for (let i = 0; i < 50; i++) if (b.allow('public', 'pub', 'engine').ok) ok++;
  t('public half budget', ok, 30);
  t('other action unaffected', b.allow('peer:b', 'disc', 'reqbundle').ok, true);
}
{ // a refused message costs no budget; prune forgets old identities
  const c = clockAt(); const b = createBudget({ refuseStrikes: 1000 }, c);
  for (let i = 0; i < 30; i++) b.allow('y', 'r', 'engine');
  c.add(60_001); t('budget refills after a minute', b.allow('y', 'r', 'engine').ok, true);
  c.add(25 * 3600_000); b.prune(); t('pruned', b.stats().length, 0);
}
{ // 12-17: an honest peer sends one data catalog per app room (~40 rooms) every 30 s: never refused
  const c = clockAt(); const b = createBudget(undefined, c); let refused = 0;
  for (let k = 0; k < 120; k++) { for (let i = 0; i < 40; i++) { if (!b.allow('fp:a', `data-app${i}`, 'seeds').ok) refused++; if (!b.allow('fp:a', `data-app${i}`, 'seedwant').ok) refused++; } c.add(30_000); }
  t('one catalog per app room passes', refused, 0);
}
{ // 12-17: a rejoin/release burst (20 catalogs in 10 s, then every 30 s) is not refused
  const c = clockAt(); const b = createBudget(undefined, c); let refused = 0;
  for (let i = 0; i < 20; i++) { if (!b.allow('fp:g', 'disc', 'engine').ok) refused++; c.add(500); }
  for (let i = 0; i < 60; i++) { if (!b.allow('fp:g', 'disc', 'engine').ok) refused++; c.add(30_000); }
  t('release burst passes', refused, 0);
}
{ // 12-17: a data-catalog flood in one room penalises that action only; the peer's engine catalogs still pass
  const c = clockAt(); const b = createBudget(undefined, c);
  for (let i = 0; i < 200; i++) { b.allow('fp:g', 'data-x', 'seeds'); c.add(50); }
  t('seeds penalised', b.allow('fp:g', 'data-x', 'seeds').ok, false);
  t('engine still passes', b.allow('fp:g', 'disc', 'engine').ok, true);
  t('seeds in another room pass', b.allow('fp:g', 'data-y', 'seeds').ok, true);
}
{ // 12-17 05:15Z: after a Chrome restart a peer re-sent ~45 data catalogs in one room inside a minute; not refused
  const c = clockAt(); const b = createBudget(undefined, c); let refused = 0;
  for (let i = 0; i < 45; i++) { if (!b.allow('fp:k', 'data-x', 'seeds').ok) refused++; c.add(1000); }
  for (let i = 0; i < 60; i++) { if (!b.allow('fp:k', 'data-x', 'seeds').ok) refused++; c.add(30_000); }
  t('seeds restart burst passes', refused, 0);
}
console.log(`${fail ? 'FAIL' : 'ok'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
