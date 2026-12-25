#!/usr/bin/env node
// The back-off after a bot wall is stored whole, in one transaction, and tried again when the database is busy (#162/19).   node tools/test-wall-backoff.mjs
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const s = readFileSync(new URL('../src/background/index.js', import.meta.url), 'utf8');
const a = s.indexOf('async function armBotWallBackoff('), b = s.indexOf('\n}\n', a) + 3; assert.ok(a > 0 && b > a);
const mk = (answers) => {
  const calls = [], until = new Map(), streak = new Map();
  const arm = new Function('_botWallStreak', '_botWallCooldownUntil', 'workerRequest', 'chrome', 'setTimeout', 'console',
    `const BOT_WALL_STREAK_RESET_MS = 36e5, BOT_WALL_COOLDOWN_MS = 12e5, BOT_WALL_COOLDOWN_MAX_MS = 72e5; let _botWallArmed = false; ${s.slice(a, b)}; return armBotWallBackoff;`)(
    streak, until, async (m) => { calls.push(m); const r = answers.shift(); if (r instanceof Error) throw r; return r || {}; },
    { action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} } }, (f) => setImmediate(f), { error() {}, warn() {} });
  return { arm, calls, until, streak };
};
const settle = () => new Promise((r) => setTimeout(r, 30));
let x = mk([]); await x.arm(['_w'], { slots: ['_w=1'], closed: 1, source: 'worker-tab' }); await settle();
assert.equal(x.calls.length, 1); assert.equal(x.calls[0].type, 'db:exec-batch');
const kv = Object.fromEntries(x.calls[0].statements.map((q) => q.params));
assert.equal(kv['bot_wall_cooldown:_w'], String(x.until.get('_w')));
assert.equal(new Date(JSON.parse(kv.bot_wall_state).retry_at).getTime(), x.until.get('_w'));      // both say the same time
assert.equal(JSON.parse(kv['bot_wall_streak:_w']).n, 1);
x = mk([new Error('timeout'), { error: 'database is offline' }, {}]); await x.arm(['_w'], { source: 'home-probe' }); await settle();
assert.equal(x.calls.length, 3);                                                                   // busy, offline, stored
x = mk([new Error('timeout')]); const p = x.arm(['_w'], { source: 'worker-tab' }); await p; x.until.clear(); await settle();
assert.equal(x.calls.length, 1);                                                                   // the wall cleared meanwhile: not written afterwards
console.log('ok');
