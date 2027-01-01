// node tools/test-private-tokens.mjs: somebody's secret in a page is replaced, everything else stays byte for byte. All values are made up.
import assert from 'node:assert/strict';
import { stripPrivateTokens as s, removedLogger } from '../src/shared/private-tokens.js';
const meta = 'EAA' + 'b1C'.repeat(40), b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), jwt = (o) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(o)}.${'s'.repeat(43)}`;
const long = 'x1'.repeat(12);
assert.equal(s(`{"MetaCapiAccessToken":"${meta}","price":200}`), '{"MetaCapiAccessToken":"REMOVED","price":200}');
assert.equal(s(`{"client_secret": "${long}","a":1}`), '{"client_secret": "REMOVED","a":1}');
assert.equal(s(`"{\\"accessToken\\":\\"${long}\\",\\"a\\":1}"`), '"{\\"accessToken\\":\\"REMOVED\\",\\"a\\":1}"');
assert.equal(s(`data-x="{&quot;privateKey&quot;:&quot;${long}&quot;,&quot;n&quot;:2}"`), 'data-x="{&quot;privateKey&quot;:&quot;REMOVED&quot;,&quot;n&quot;:2}"');
assert.equal(s(`["${meta}"]`), '["REMOVED"]');
const mail = jwt({ userId: 7, email: 'somebody@example.com' });
assert.equal(s(`&q;mapsToken&q;:&q;${mail}/07x&q;,&q;mapsId&q;:&q;1&q;`), '&q;mapsToken&q;:&q;REMOVED/07x&q;,&q;mapsId&q;:&q;1&q;');
// Left alone: a picture, a widget's or a picture link's token, a browser key, short and empty values, an address, a form.
for (const t of [`<img src="data:image/jpeg;base64,/9j/${meta}AA/b+${meta}=">`, `{"token":"${jwt({ context: 'evi', tenant: 1 })}"}`, `<img src="https://x/a.jpg?token=${jwt({ url: 'a.jpg', exp: 1 })}">`,
  `{apiKey: "${long}", "GOOGLE_MAP_API_KEY":"AIza${'b'.repeat(35)}"}`, '{"accessToken":"","password":"short"}', '{"password_js_src":"https://example.com/js/zxcvbn.min.js"}', '<input type="password" name="password" value="">', 'שלום "עולם"']) assert.equal(s(t), t);
assert.equal(s(null), null);
{ const told = []; s(`{"accessToken":"${long}","x":{"accessToken":"${long}"},"m":"${meta}","t":"${mail}"}`, (k, c) => told.push([k, c])); assert.deepEqual(told, [['accessToken', 2], ['meta-token', 1], ['login-token', 1]]); }
{ const rows = []; s(`{"accessToken":"${long}"}`, removedLogger((q, p) => rows.push(p))('https://x.example/a?b=secret')); await 0; await 0; assert.deepEqual(rows, [['x.example: 1 x accessToken removed before storing', '{"site":"x.example","field":"accessToken","n":1}']]); }
const big = ('<p>"a":"b" שלום</p>' + '"'.repeat(5)).repeat(200000), t0 = Date.now(); assert.equal(s(big), big); assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms for ${big.length} characters`);
console.log('ok');
