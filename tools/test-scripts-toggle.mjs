#!/usr/bin/env node
// Allowing user scripts after the extension was loaded must be noticed without a restart (#1202/7).   node tools/test-scripts-toggle.mjs
import assert from 'node:assert';
globalThis.chrome = { runtime: { id: 'x' } };                       // as Chrome starts the worker while the toggle is off
const { caps } = await import('../src/shared/browser-caps.js');
const R = await import('../src/shared/script-registry.js');
assert.equal(caps.userScripts, false); assert.equal(R.registrationBackend(), 'none'); assert.equal(R.supportsRuntimeCode(), false);
const reg = []; chrome.userScripts = { register: async (s) => reg.push(...s), getScripts: async () => reg, configureWorld: async () => {} };   // the user allows scripts
assert.equal(caps.userScripts, true); assert.equal(R.registrationBackend(), 'userScripts'); assert.equal(R.supportsRuntimeCode(), true);
await R.registerScripts([{ id: 'a', js: [{ code: '1' }] }]); assert.deepEqual((await R.getRegisteredScripts()).map((s) => s.id), ['a']);
delete chrome.userScripts; assert.equal(R.registrationBackend(), 'none');   // and turned off again
console.log('ok');
