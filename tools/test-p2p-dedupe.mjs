// Tests for src/shared/p2p-dedupe.js (#1102 item 5). Run: node tools/test-p2p-dedupe.mjs
import { createDedupe } from '../src/shared/p2p-dedupe.js';

let pass = 0, fail = 0;
const t = (name, got, want) => { if (got === want) pass++; else { fail++; console.log(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } };
const clockAt = () => { let now = 1_000_000; const c = () => now; c.add = (ms) => { now += ms; }; return c; };
const cat = { displayName: 'a', scrapers: [{ slug: 'x', head: 'abc' }] };

{ // a repeat inside the window is dropped, once the window passes it is handled again
  const c = clockAt(); const d = createDedupe(undefined, c);
  t('first handled', d.check('peer:a', 'p1', 'disc', 'engine', cat).dup, false);
  c.add(1000);
  t('repeat dropped', d.check('peer:a', 'p1', 'disc', 'engine', { ...cat }).dup, true);
  c.add(15_000);
  t('after window handled', d.check('peer:a', 'p1', 'disc', 'engine', cat).dup, false);
  t('counted', d.stats()[0].dupes, 1);
}
{ // honest periodic catalogs (every 30 s) are never dropped
  const c = clockAt(); const d = createDedupe(undefined, c); let dups = 0;
  for (let i = 0; i < 120; i++) { if (d.check('peer:a', 'p1', 'disc', 'engine', cat).dup) dups++; c.add(30_000); }
  t('periodic never dropped', dups, 0);
}
{ // a new connection, another room, type or content is not a repeat
  const c = clockAt(); const d = createDedupe(undefined, c);
  d.check('peer:a', 'p1', 'disc', 'engine', cat);
  t('new peer id handled', d.check('peer:a', 'p2', 'disc', 'engine', cat).dup, false);
  t('other room handled', d.check('peer:a', 'p1', 'zip', 'engine', cat).dup, false);
  t('other type handled', d.check('peer:a', 'p1', 'disc', 'seeds', cat).dup, false);
  t('other content handled', d.check('peer:a', 'p1', 'disc', 'engine', { ...cat, displayName: 'b' }).dup, false);
  t('other identity handled', d.check('peer:b', 'p1', 'disc', 'engine', cat).dup, false);
}
{ // binary and oversized messages are never deduped
  const c = clockAt(); const d = createDedupe({ maxChars: 100 }, c);
  const bin = new Uint8Array([1, 2, 3]);
  d.check('p', 'x', 'r', 'sendbundle', bin);
  t('binary not deduped', d.check('p', 'x', 'r', 'sendbundle', bin).dup, false);
  const big = { s: 'y'.repeat(200) };
  d.check('p', 'x', 'r', 'sendlogs', big);
  t('oversized not deduped', d.check('p', 'x', 'r', 'sendlogs', big).dup, false);
}
{ // a flood of identical messages: one handled per window, memory bounded
  const c = clockAt(); const d = createDedupe({ maxEntries: 100 }, c); let handled = 0;
  for (let i = 0; i < 3000; i++) { if (!d.check('peer:f', 'p', 'disc', 'engine', cat).dup) handled++; c.add(20); }
  t('flood: one per 15 s window', handled, 4);
  for (let i = 0; i < 1000; i++) d.check('peer:f', 'p', 'disc', 'seedwant', { seedId: i });
  t('memory capped', d.size() <= 101, true);
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
