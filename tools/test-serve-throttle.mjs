// The pause between served seed frames (#393/9). Virtual clock, no DB. Usage: node tools/test-serve-throttle.mjs
import { createServeThrottle, MAX_PAUSE_MS } from '../src/shared/serve-throttle.js';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const make = (factor = 2) => { const s = { t: 0, slept: [], slow: [] };
  s.run = createServeThrottle({ factor: () => factor, now: () => s.t, sleep: async (ms) => { s.slept.push(ms); s.t += ms; } });
  s.work = (ms, wait = 0) => async (waited) => { s.t += wait + ms; waited(wait); return 'ok'; };
  return s; };
{ const s = make(); await s.run(s.work(1000)); await s.run(s.work(1000)); ok(s.slept[0] === 2000, `1 s of work pauses 2 s (${s.slept})`); }
{ const s = make(); const a = s.run(s.work(1000, 100_000), { onSlow: (x) => s.slow.push(x) }); const b = s.run(s.work(500)); await Promise.all([a, b]);
  ok(s.slept[0] === 2000, `100 s in line + 1 s of work pauses 2 s, not 202 (${s.slept[0]})`); ok(s.slow[0].waited === 100_000, 'the log says how much was waiting'); }
{ const s = make(); await s.run(s.work(60_000)); await s.run(s.work(1)); ok(s.slept[0] === MAX_PAUSE_MS, `one pause is capped (${s.slept[0]})`); }
{ const s = make(0); await s.run(s.work(5000)); await s.run(s.work(1)); ok(!s.slept.length, 'factor 0 = no pause'); }
{ const s = make(); let built = 0; const a = s.run(s.work(40_000)); const f = async () => { built++; return 'x'; };
  const gone = s.run(f, { wanted: () => false }).then(() => 'built', () => 'dropped'); const here = s.run(f, { wanted: () => true });
  await a; ok(await gone === 'dropped', 'nobody waiting: not built'); ok(await here === 'x' && built === 1, 'somebody waiting: built'); }
{ const s = make(); ok(await s.run(async () => 'x', { wanted: () => false }) === 'x', 'a piece not yet late is always built'); }
{ const s = make(); const e = await s.run(async () => { throw new Error('boom'); }).catch((x) => x.message); ok(e === 'boom' && await s.run(async () => 1) === 1, 'a failed regen does not stop the chain'); }
console.log(`${pass} pass, ${fail} fail`); process.exit(fail ? 1 : 0);
