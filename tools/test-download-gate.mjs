// Tests for src/shared/download-gate.js (#393/9). Run: node tools/test-download-gate.mjs
import { mustWait, minDiffFor, noteAttempt, noteOutcome, parseAttempts } from '../src/shared/download-gate.js';
let pass = 0, fail = 0;
const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) pass++; else { fail++; console.log(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } };
const H = 3600_000, M = 60_000, T0 = 1_800_000_000_000;
const W = { intervalMs: 2 * H, newSeedMs: 20 * M, retryMs: 90_000 };
const full = { rows: 294_283, ih: 'full2', size: 50e6 }, top = { rows: 8_716, ih: 'top1', size: 45e3 };
{ // the 12-24 case: a small top-up, then the whole table
  let a = noteAttempt([], { ms: T0 - 3 * H, rows: 277_152, ih: 'full1' });
  a = noteOutcome(a, 'full1');
  a = noteAttempt(a, { ms: T0, rows: top.rows, ih: top.ih });
  t('full copy not held by a top-up', mustWait({ attempts: a, seed: full, nowMs: T0 + M, ...W }), false);
  for (let i = 1; i <= 50; i++) a = noteAttempt(a, { ms: T0 + i * M, rows: 300 + i * 10, ih: 'd' + i });
  t('50 top-ups later: still not held', mustWait({ attempts: a, seed: full, nowMs: T0 + 51 * M, ...W }), false);
  t('the last big attempt is remembered', a.some((x) => x.ih === 'full1'), true);
  a = noteAttempt(a, { ms: T0 + H, rows: full.rows, ih: full.ih });
  t('the full copy holds itself', mustWait({ attempts: a, seed: full, nowMs: T0 + 2 * H, ...W }), true);
  t('and a top-up after it', mustWait({ attempts: a, seed: { ...top, ih: 'z' }, nowMs: T0 + H + M, ...W }), true);
  t('until the interval ends', mustWait({ attempts: a, seed: full, nowMs: T0 + 3 * H, ...W }), false);
}
{ // a new seed after a finished one waits 20 min, also after a restart; after an unfinished one the full interval
  let a = noteAttempt([], { ms: T0, rows: 290_000, ih: 'full1' });
  t('unfinished: 2 h', mustWait({ attempts: a, seed: full, nowMs: T0 + 30 * M, ...W }), true);
  a = parseAttempts(JSON.stringify({ k: noteOutcome(a, 'full1') })).get('k');
  t('finished, after restart: 19 min waits', mustWait({ attempts: a, seed: full, nowMs: T0 + 19 * M, ...W }), true);
  t('finished, after restart: 21 min goes', mustWait({ attempts: a, seed: full, nowMs: T0 + 21 * M, ...W }), false);
  t('the same seed waits 2 h', mustWait({ attempts: a, seed: { ...full, ih: 'full1' }, nowMs: T0 + H, ...W }), true);
  t('a broken-off try goes after 90 s', mustWait({ attempts: a, seed: full, nowMs: T0 + 100_000, ...W, retry: true }), false);
}
{ // small gaps
  const a = noteOutcome(noteAttempt([], { ms: T0, rows: 290_000, ih: 'd1' }), 'd1');
  const m = (att, seed, h) => minDiffFor({ attempts: att, seed, nowMs: T0 + h * H, minDiffRows: 200 });
  t('49 rows wait on day one', m(a, full, 23), 200);
  t('any row after a day', m(a, full, 24), 1);
  const big = { rows: 294_283, size: 440e6 };
  t('a big file waits three days', [m(a, big, 71), m(a, big, 72)], [200, 1]);
  const none = noteOutcome(a, 'd1', { landed: 0 });
  t('a pull that landed nothing waits a week', [m(none, full, 167), m(none, full, 168)], [200, 1]);
  t('one that landed rows: a day', m(noteOutcome(a, 'd1', { landed: 49 }), full, 24), 1);
  t('a small seed: any row, always', m(a, top, 0), 1);
  t('few heavy rows: a quarter', m(noteOutcome(noteAttempt([], { ms: T0, rows: 500, ih: 'x' }), 'x'), { rows: 500, size: 230e6 }, 1), 125);
  t('never pulled: any row', m([], full, 0), 1);
}
{ // the 12-25 case: the pull that was due broke off at 4.9 %
  const big = { rows: 12_866, size: 440e6, ih: 'b1' };
  const m = (att, min, ih = big.ih) => minDiffFor({ attempts: att, seed: { ...big, ih }, nowMs: T0 + min * M, minDiffRows: 200 });
  let a = noteAttempt([], { ms: T0, rows: big.rows, ih: big.ih });
  t('broken off: any row takes it up again', m(a, 10), 1);
  t('and after a restart', m(parseAttempts(JSON.stringify({ k: a })).get('k'), 10), 1);
  t('its pace is still mustWait', [mustWait({ attempts: a, seed: big, nowMs: T0 + M, ...W, retry: true }), mustWait({ attempts: a, seed: big, nowMs: T0 + 2 * M, ...W, retry: true })], [true, false]);
  t('finished: three days', m(noteOutcome(a, 'b1', { landed: 56 }), 10), 200);
  for (let i = 1; i < 10; i++) a = noteAttempt(a, { ms: T0, rows: big.rows, ih: big.ih });
  t('ten broken tries in a row: the normal wait', [a[0].tries, m(a, 10)], [10, 200]);
  t('past ten tries a newer file goes after a day', [m(a, 23 * 60, 'b9'), m(a, 25 * 60, 'b9'), m(a, 25 * 60)], [200, 1, 200]);
  t('a finished one starts the count again', noteAttempt(noteOutcome(a, 'b1'), { ms: T0, rows: big.rows, ih: 'b2' })[0].tries, undefined);
}
{ // the old record and a broken one
  const old = parseAttempts(null, JSON.stringify({ 'a:ids': T0 }));
  t('old record counts against every size', mustWait({ attempts: old.get('a:ids'), seed: full, nowMs: T0 + H, ...W }), true);
  t('broken json is empty', parseAttempts('{', 'x').size, 0);
}
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
