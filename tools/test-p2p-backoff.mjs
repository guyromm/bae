// Tests for src/shared/p2p-backoff.js (#1102 item 4). Run: node tools/test-p2p-backoff.mjs
import { createBackoff, jittered } from '../src/shared/p2p-backoff.js';

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) pass++; else { fail++; console.log(`FAIL ${name}`); } };

// Doubling and cap, no jitter.
{
  let now = 0; const b = createBackoff({ baseMs: 1000, maxMs: 8000, jitter: 0 }, () => now);
  t('fresh key is ready', b.ready('a'));
  t('1st wait = base', b.fail('a').waitMs === 1000);
  t('not ready during the wait', !b.ready('a'));
  now = 1000; t('ready when the wait ends', b.ready('a'));
  t('2nd wait doubles', b.fail('a').waitMs === 2000);
  t('3rd', b.fail('a').waitMs === 4000);
  t('4th', b.fail('a').waitMs === 8000);
  t('capped', b.fail('a').waitMs === 8000 && b.get('a').n === 5);
  t('other key independent', b.ready('b'));
  b.ok('a'); t('success resets', b.ready('a') && b.fail('a').waitMs === 1000);
  t('huge n does not overflow', (() => { for (let i = 0; i < 2000; i++) b.fail('z'); return b.get('z').waitMs === 8000; })());
}
// Jitter stays within +-20% and spreads.
{
  const b = createBackoff({ baseMs: 300e3, maxMs: 3600e3 }, () => 0);
  const w = Array.from({ length: 200 }, (_, i) => { b.ok('k'); return b.fail('k').waitMs; });
  t('jitter within bounds', w.every((x) => x >= 240e3 && x <= 360e3));
  t('jitter spreads', new Set(w).size > 50);
  const lo = createBackoff({ baseMs: 1000, maxMs: 1000 }, () => 0, () => 0).fail('x').waitMs;
  const hi = createBackoff({ baseMs: 1000, maxMs: 1000 }, () => 0, () => 0.999999).fail('x').waitMs;
  t('jitter edges', lo === 800 && hi === 1200);
  t('jittered()', jittered(1000, 0.2, () => 0.5) === 1000 && jittered(1000, 0.2, () => 0) === 800);
}
// Twenty keys failing in the same millisecond do not come back in the same second.
{
  const b = createBackoff({ baseMs: 300e3, maxMs: 3600e3 }, () => 0);
  const secs = new Set(Array.from({ length: 20 }, (_, i) => Math.floor(b.fail(`app${i}`).until / 1000)));
  t('simultaneous failures drift apart', secs.size >= 15);
}
// Prune drops long-healed keys only.
{
  let now = 0; const b = createBackoff({ baseMs: 1000, maxMs: 4000, jitter: 0 }, () => now);
  b.fail('old'); now = 5000; b.fail('new');
  now = 1000 + 8001; b.prune();
  t('prune drops a key healed long ago', b.get('old') === null);
  t('prune keeps a recent key', b.get('new') !== null && b.size === 1);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
