#!/usr/bin/env node
// Rules of a consumer zip made for one person (#37/17).   node tools/test-person-zip.mjs
import assert from 'node:assert';
import { zipFileName, cleanDevelopers, installSteps } from '../src/shared/person-zip.js';
assert.equal(zipFileName('Dana Levi', 'v1'), 'bae-dana-levi.zip');
assert.equal(zipFileName('דנה', 'v1'), 'bae-דנה.zip');
assert.equal(zipFileName(' ../ ', 'v1'), 'bae-v1.zip');            // nothing usable: the version
assert.equal(zipFileName(undefined, 'v1'), 'bae-v1.zip');
assert.deepEqual(cleanDevelopers(['gh:some-dev', 'gh:some-dev', 'email:a@b.c', 'key:SHA256:x', 'gh:bad name', null]), ['gh:some-dev']);
assert.deepEqual(cleanDevelopers('gh:x'), []);
assert.ok(installSteps('bae-x.zip')[0].includes('bae-x.zip') && installSteps('x').some((s) => s.includes('Allow User Scripts')));
assert.ok(!installSteps('x', { collect: false }).some((s) => /User Scripts|sign in/.test(s)) && installSteps('x', { collect: false }).length === 4);
console.log('ok');
