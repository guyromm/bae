// node tools/test-gunzip.mjs
import assert from 'node:assert/strict'; import { gzipSync } from 'node:zlib'; import { isGzip, gunzipText } from '../src/shared/gunzip.js';
const bin = (t) => gzipSync(Buffer.from(t)).toString('latin1'), xml = '<?xml version="1.0"?><urlset>' + '<url><loc>https://x/זאפה/</loc></url>'.repeat(5000) + '</urlset>';
assert.equal(isGzip(bin(xml)), true); assert.equal(isGzip(xml), false); assert.equal(isGzip(''), false);
assert.equal(await gunzipText(bin(xml), 1e7), xml);
await assert.rejects(gunzipText(bin('a'.repeat(3e6)), 1e6), /unpacked/); await assert.rejects(gunzipText(bin(xml).slice(0, 40), 1e7));
console.log('ok');
