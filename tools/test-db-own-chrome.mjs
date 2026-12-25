#!/usr/bin/env node
// db.mjs never answers from another browser's database when this install's port is configured (#1459).   node tools/test-db-own-chrome.mjs
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const dir = mkdtempSync(join(tmpdir(), 'dbport-')), other = 39417, dead = 39418;
mkdirSync(join(dir, 'tools')); cpSync(new URL('./db.mjs', import.meta.url).pathname, join(dir, 'tools/db.mjs')); writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
// a stand-in for a second browser: 'chrome' and the port on its command line, and it reports every visit
const seen = join(dir, 'seen');
const srv = spawn(process.execPath, ['-e', `require('http').createServer((q,r)=>{require('fs').appendFileSync(${JSON.stringify(seen)},'x');r.end('[]')}).listen(${other},'127.0.0.1',()=>console.log('up'))`, 'chrome', `--remote-debugging-port=${other}`], { stdio: ['ignore', 'pipe', 'ignore'] });
await new Promise((r) => srv.stdout.once('data', r));
const visits = async () => { const { readFileSync } = await import('node:fs'); try { return readFileSync(seen, 'utf8').length; } catch { return 0; } };
const run = (env) => spawnSync(process.execPath, [join(dir, 'tools/db.mjs'), '-tA', 'SELECT 1'], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
try {
  let r = run({ CfT_PORT: String(dead) }); assert.notEqual(r.status, 0); assert.equal(await visits(), 0, 'asked another browser although the port is in the environment');
  writeFileSync(join(dir, '.env'), `CfT_PORT=${dead}\n`);
  r = run({}); assert.notEqual(r.status, 0); assert.equal(await visits(), 0, 'asked another browser although the port is in .env');
  r = run({ CDP_PORT: String(other) }); assert.ok(await visits() > 0, 'an explicit port must be used');
  console.log('ok');
} finally { srv.kill(); rmSync(dir, { recursive: true, force: true }); }
