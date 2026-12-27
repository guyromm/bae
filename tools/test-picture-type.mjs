// node tools/test-picture-type.mjs [picture.jfif]: an unlabelled picture gets its type from its first bytes; labels are kept.
import assert from 'node:assert'; import { readFileSync } from 'node:fs';
import { pictureType } from '../src/shared/picture-type.js';
const b = (s) => Buffer.from(s, 'latin1').toString('base64'), G = 'application/octet-stream';
assert.equal(pictureType(G, b('\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01')), 'image/jpeg');
assert.equal(pictureType('', b('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')), 'image/png');
assert.equal(pictureType('binary/octet-stream', b('RIFF\x10\0\0\0WEBPVP8 ')), 'image/webp');
assert.equal(pictureType(G, b('GIF89a..........')), 'image/gif');
assert.equal(pictureType(G, b('\0\0\0\x1cftypavif\0\0\0\0')), 'image/avif');
assert.equal(pictureType(G, b('<!doctype html><html>')), G); assert.equal(pictureType(G, ''), G); assert.equal(pictureType('', undefined), '');
assert.equal(pictureType('text/html', b('\xff\xd8\xff\xe0')), 'text/html'); assert.equal(pictureType('image/png', b('\xff\xd8\xff')), 'image/png');
if (process.argv[2]) assert.equal(pictureType(G, readFileSync(process.argv[2]).toString('base64')), 'image/jpeg');
console.log('ok');
