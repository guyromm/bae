#!/usr/bin/env node
// Resending the catalogs after every single seed (#393/9): 435 seeds must not mean 435 resends.   node tools/test-coalesce.mjs
import assert from 'node:assert';
import { coalesce } from '../src/shared/coalesce.js';
let t = 0; const q = [];
const opt = { now: () => t, later: (f, ms) => q.push({ at: t + ms, f }) }, tick = async () => { for (let i = 0; i < 5; i++) await null; };
const to = async (end) => { for (;;) { q.sort((a, b) => a.at - b.at); if (!q.length || q[0].at > end) break; const x = q.shift(); t = Math.max(t, x.at); x.f(); await tick(); } t = Math.max(t, end); };
{ const runs = []; let state = 0; const go = coalesce(async () => { runs.push([t, state]); }, 10_000, opt);
  for (let i = 1; i <= 435; i++) { state = i; go(); await tick(); await to(t + 100); }     // a restart: one seed every 0.1 s
  await to(t + 20_000);
  assert.ok(runs.length <= 6, `435 seeds in 43 s: ${runs.length} resends`); assert.equal(runs[0][0], 0, 'the first goes out at once');
  assert.equal(runs.at(-1)[1], 435, 'the last seed is in the last resend');
  const n = runs.length; await to(t + 60_000); assert.equal(runs.length, n, 'nothing more when nothing changes');
  const t1 = t; go(); await tick(); assert.equal(runs.at(-1)[0], t1, 'after a quiet time it goes out at once again');
  console.log(`ok: 435 seeds -> ${n} resends`); }
{ let done, runs = 0; const go = coalesce(() => { runs++; return new Promise((r) => { done = r; }); }, 10_000, opt); await to(t + 60_000);
  go(); await tick(); go(); go(); await to(t + 60_000); assert.equal(runs, 1, 'never two at once'); done(); await tick(); await to(t + 10_000); assert.equal(runs, 2, 'a change during a run gets its own'); }
{ let runs = 0; const go = coalesce(async () => { runs++; throw new Error('x'); }, 10, opt); await to(t + 100); go(); await tick(); await to(t + 100); go(); await tick(); assert.equal(runs, 2, 'an error does not stop the next one'); }
console.log('all pass');
