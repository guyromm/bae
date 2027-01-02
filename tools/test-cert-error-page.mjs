// node tools/test-cert-error-page.mjs: which tab counts as standing on one of Chrome's error pages (#162/26).
import assert from 'node:assert';
import { onErrorPage } from '../src/shared/cert-error-page.js';
const NO = 'Cannot attach to this target.', BUSY = 'Another debugger is already attached to the tab with id: 1.';
const run = async (frame, attachError, inPage = false) => {
  const calls = [];
  const chrome = { webNavigation: { getFrame: async () => { if (frame === 'throw') throw new Error('no tab'); return frame; } },
    debugger: { attach: async () => { calls.push('attach'); if (attachError) throw new Error(attachError); }, sendCommand: async () => ({ result: { value: inPage } }), detach: async () => { calls.push('detach'); } } };
  return [await onErrorPage(chrome, 1), calls.join()];
};
const failed = { url: 'https://site.test/#_w=1', errorOccurred: true };
assert.deepEqual(await run(failed, NO), [true, 'attach']);
assert.deepEqual(await run(failed, null), [false, 'attach,detach']);           // a healthy page whose last navigation was cancelled
assert.deepEqual(await run(failed, null, true), [true, 'attach,detach']);      // no connection, capture not attached
assert.deepEqual(await run(failed, BUSY), [false, 'attach']);
assert.deepEqual(await run({ ...failed, errorOccurred: false }, NO), [false, '']);
assert.deepEqual(await run({ ...failed, url: 'chrome://settings/' }, NO), [false, '']);
for (const f of [null, 'throw']) assert.deepEqual(await run(f, NO), [false, '']);
console.log('ok');
