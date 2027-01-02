// node tools/test-host-match.mjs
import assert from 'node:assert';
import { hostMatchLength, mostSpecificApp } from '../src/shared/host-match.js';
const apps = [{ slug: 'platform', hosts: ['x.shop.test', 'shop.test'] }, { slug: 'one', hosts: ['one.shop.test'] }, { slug: 'other', hosts: ['other.test'] }];
const of = (h) => mostSpecificApp(apps, h, (a) => a.hosts)?.slug;
assert.equal(of('one.shop.test'), 'one');        // though the platform's app comes first
assert.equal(of('two.shop.test'), 'platform');
assert.equal(of('www.other.test'), 'other');
assert.equal(of('another.test'), undefined);     // not a parent domain
assert.equal(of(''), undefined);
assert.equal(hostMatchLength([null, 'a.test'], 'a.test'), 6);
assert.equal(mostSpecificApp([{ slug: 'running', hosts: ['a.test'] }, { slug: 'paused', hosts: ['a.test'] }], 'a.test', (a) => a.hosts).slug, 'running');   // a tie: the first one
console.log('ok');
