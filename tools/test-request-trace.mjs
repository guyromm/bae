// #955: the one line that says where a hung dashboard request stopped. Usage: node tools/test-request-trace.mjs
import { createTrace, whereStopped } from '../src/shared/request-trace.js';
let fail = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fail++; };
const s = 1000, W = (sw, off) => whereStopped({ sent: s, sw, off }).stop, P = { received: s, posted: s, portMsgId: 1 };
for (const [re, sw, off] of [[/does not answer/, undefined], [/never received/, null], [/did not pass it on/, { received: s }], [/never arrived in the offscreen/, P, null],
  [/waiting in the offscreen queue/, P, { queued: s }], [/no answer from it/, P, { queued: s, dispatched: s }], [/never arrived in the service worker/, P, { queued: s, dispatched: s, answered: s }],
  [/port .* failed: gone/, P, { queued: s, dispatched: s, answered: s, portError: 'gone' }], [/did not reach the caller/, { ...P, replied: s }, { queued: s, dispatched: s, answered: s }]]) ok(re.test(W(sw, off)), W(sw, off));
ok(whereStopped({ sent: s, sw: { received: 1500 }, off: null }).times.received === '+0.5s', 'times count from the moment it was sent');
const t = createTrace(3); for (const k of [1, 2, 3, 4]) t.mark(k, 'queued'); ok(!t.get(1) && t.get(4), 'only the last requests are kept');
t.mark(undefined, 'received'); ok(t.get(undefined) === null, 'a message without a number is not kept');
console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
