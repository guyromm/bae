// Engine updates and developer trust (#1164/1): a peer's engine bundle moves our engine only when every NEW commit is by a
// trusted developer; otherwise it is held (_meta engine_update_pending) until the user applies it. Real SQLite
// (node:sqlite) and real git objects. History: A1 -> A2 (installed, by alice) -> A3 (alice) -> B4 (bob).
// Usage: node tools/test-engine-trust.mjs
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { signArgs, testKey } from './test-signing.mjs';
registerHooks({ load(url, ctx, next) {
  const r = next(url, ctx);
  if (url.includes('/src/') && r.source) {
    const src = String(r.source);
    if (src.includes('import.meta.glob(')) return { ...r, source: src.replaceAll('import.meta.glob(', '((..._a) => ({}))(') };
  }
  return r;
} });
globalThis.fetch = async () => ({ status: 404, ok: false, json: async () => [] });   // no GitHub in the test
const { importBundle, applyHeldEngineUpdate } = await import('../src/db/scraper-git.js');

let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const TABLES = ['scraper', 'scraper_git_object', 'scraper_git_ref', 'app_commit_sig', 'app_trust', 'dev_trust', 'github_account', 'github_signing_key', '_meta', 'p2p_code_graft'];
const SCHEMA = TABLES.map((t) => readFileSync(new URL(`../sql/schema/${t}.TABLE.sql`, import.meta.url), 'utf8')).join('\n');
const mkdb = () => {
  const d = new DatabaseSync(':memory:'); d.exec(SCHEMA);
  return { d, query: async (sql, params = []) => {
    const st = d.prepare(sql.replace(/\$(\d+)/g, '?$1'));
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: st.all(...params) };
    const r = st.run(...params); return { rows: [], affectedRows: r.changes };
  } };
};

const dir = mkdtempSync(join(tmpdir(), 'engine-trust-'));
let sign = true;
const g = (who, ...a) => execFileSync('git', ['-C', dir, ...(sign ? signArgs(who) : ['-c', 'commit.gpgsign=false']), ...a], { encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@x`, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@x` } }).trim();
g('t', 'init', '-q', '-b', 'ext-sqlite');
const commit = (who, f) => { writeFileSync(join(dir, f), f); g(who, 'add', '-A'); g(who, 'commit', '-q', '-m', `add ${f}`); return g(who, 'rev-parse', 'HEAD'); };
const A1 = commit('alice', 'a1'), A2 = commit('alice', 'a2'), A3 = commit('alice', 'a3'), B4 = commit('bob', 'b4');
sign = false; const U5 = commit('alice', 'u5'); sign = true;   // unsigned, naming a trusted developer
const objects = [];
for (const ab of readdirSync(join(dir, '.git/objects')).filter((x) => /^[0-9a-f]{2}$/.test(x)))
  for (const rest of readdirSync(join(dir, '.git/objects', ab)))
    objects.push({ sha: ab + rest, type: g('t', 'cat-file', '-t', ab + rest), hex: readFileSync(join(dir, '.git/objects', ab, rest)).toString('hex') });
rmSync(dir, { recursive: true, force: true });

const keyOf = Object.fromEntries(['alice', 'bob'].map((w) => [w, 'key:' + execFileSync('ssh-keygen', ['-lf', testKey(w) + '.pub'], { encoding: 'utf8' }).split(' ')[1]]));
const setup = async () => {
  const db = mkdb();
  for (const o of objects) await db.query(`INSERT INTO scraper_git_object (scraper_id, sha, type, content) VALUES ('engine', ?, ?, x'${o.hex}')`, [o.sha, o.type]);
  for (const [ref, sha] of [['refs/heads/ext-sqlite', A2], ['HEAD', 'ref: refs/heads/ext-sqlite']]) await db.query(`INSERT INTO scraper_git_ref (scraper_id, ref, sha) VALUES ('engine', ?, ?)`, [ref, sha]);
  await db.query(`INSERT INTO scraper (id, scraper_id, table_prefix, installed_sha, enabled) VALUES ('engine', 'engine', 'engine_', ?, 0)`, [A2]);
  return db;
};
const bundle = (head) => ({ scraperId: 'engine', slug: 'engine', head, objects: [], refs: [{ ref: 'refs/heads/ext-sqlite', sha: head }, { ref: 'HEAD', sha: 'ref: refs/heads/ext-sqlite' }] });
const inst = async (db) => (await db.query(`SELECT installed_sha FROM scraper WHERE id = 'engine'`)).rows[0].installed_sha;
const ref = async (db) => (await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = 'engine' AND ref = 'refs/heads/ext-sqlite'`)).rows[0].sha;
const pending = async (db) => { const v = (await db.query(`SELECT value FROM _meta WHERE key = 'engine_update_pending'`)).rows[0]?.value; return v ? JSON.parse(v) : null; };

// 1. New commit by the existing developer only: applies by itself; the first check trusts alice (how = existing).
{
  const db = await setup();
  const r = await importBundle(db, bundle(A3), { sourceKind: 'peer', sourceRef: 'p1' });
  ok(!r.heldForTrust, '1: not held');
  ok(await inst(db) === A3 && await ref(db) === A3, '1: engine moved to A3');
  ok((await db.query(`SELECT how FROM dev_trust WHERE dev = '${keyOf.alice}' AND app = 'engine'`)).rows[0]?.how === 'existing', '1: alice seeded as existing');
  ok(!(await pending(db)), '1: nothing pending');
}
// 2. A new commit by an untrusted developer: held, nothing moves; Apply with trust moves it.
{
  const db = await setup();
  const r = await importBundle(db, bundle(B4), { sourceKind: 'peer', sourceRef: 'p1' });
  ok(r.heldForTrust && r.heldForTrust.untrusted.includes('bob'), '2: held for bob');
  ok(await inst(db) === A2 && await ref(db) === A2, '2: engine and ref unchanged');
  const p = await pending(db);
  ok(p && p.head === B4 && p.count === 2, `2: pending B4 with its 2 new commits (A3, B4): ${p && p.count}`);
  ok(p.commits.some((c) => c.subject === 'add b4'), '2: commit subjects listed');
  const a = await applyHeldEngineUpdate(db, p);
  ok(a.advanced && await inst(db) === B4 && await ref(db) === B4, '2: apply moves engine to B4');
}
// 3. Bob trusted for the engine: the same update applies by itself.
{
  const db = await setup();
  await importBundle(db, bundle(A2), { sourceKind: 'peer' });   // no-op import: nothing new
  await db.query(`INSERT INTO dev_trust (dev, app, how) VALUES ('${keyOf.bob}', 'engine', 'user')`);
  await db.query(`INSERT INTO app_trust (app, how, head) VALUES ('engine', 'existing', ?)`, [A2]);
  await db.query(`INSERT INTO dev_trust (dev, app, how) VALUES ('${keyOf.alice}', '*', 'user')`);
  const r = await importBundle(db, bundle(B4), { sourceKind: 'peer' });
  ok(!r.heldForTrust && await inst(db) === B4, '3: trusted bob, applied');
}
// 4. A held update the store later overtakes (installed moved past it): apply keeps the newer ref.
{
  const db = await setup();
  await importBundle(db, bundle(B4), { sourceKind: 'peer' });
  const p = await pending(db);
  await db.query(`UPDATE scraper_git_ref SET sha = ? WHERE scraper_id = 'engine' AND ref = 'refs/heads/ext-sqlite'`, [B4]);
  await db.query(`UPDATE scraper SET installed_sha = ? WHERE id = 'engine'`, [B4]);
  const a = await applyHeldEngineUpdate(db, { ...p, head: A3, refs: [{ ref: 'refs/heads/ext-sqlite', sha: A3 }] });
  ok(!a.advanced && a.refused.includes('refs/heads/ext-sqlite') && await ref(db) === B4, '4: an older held update never moves the engine back');
}
// 5. An import reads the store's commits once and never its file contents (551 MB on a real store: a 2.5-minute stall, 12-22).
{
  const db = await setup();
  const reads = [], q = db.query;
  db.query = (sql, params) => { if (/hex\(content\)/.test(sql) && !/sha = /.test(sql)) reads.push(sql); return q(sql, params); };
  await importBundle(db, bundle(A3), { sourceKind: 'peer' });
  ok(reads.length === 1 && /type = 'commit'/.test(reads[0]), `5: one commits-only read of the store: ${reads.length}`);
}
// 6. An unsigned new commit is refused even when it names a trusted developer, and Apply refuses it too (12-22).
{
  const db = await setup();
  await db.query(`INSERT INTO app_trust (app, how, head) VALUES ('engine', 'existing', ?)`, [A2]);
  for (const d of ['email:alice@x', keyOf.alice, keyOf.bob]) await db.query(`INSERT INTO dev_trust (dev, app, how) VALUES (?, '*', 'user')`, [d]);
  const r = await importBundle(db, bundle(U5), { sourceKind: 'peer' });
  const p = await pending(db);
  ok(r.heldForTrust && await inst(db) === A2 && await ref(db) === A2, '6: nothing moved');
  ok(p?.unsigned?.length === 1 && p.unsigned[0].sha === U5, '6: the unsigned commit is named');
  let e = null; try { await applyHeldEngineUpdate(db, p); } catch (x) { e = x.message; }
  ok(/without a valid signature/.test(e || '') && await inst(db) === A2, `6: Apply refused (${e})`);
}
// 7. CODE TRUST IN A PEER (#1220): the held result says what cost the peer its code trust; an unknown signing key counts only
// when GitHub could be asked; a key the user trusts never counts. Set and restore keep the other peers.
{
  const { codeDistrust, setCodeDistrust, trustOverview, setDevTrust } = await import('../src/db/app-developers.js');
  const db = await setup();
  let r = await importBundle(db, bundle(B4), { sourceKind: 'peer' });
  ok(r.heldForTrust.foreign.map((d) => d.label).join() === 'bob' && !r.heldForTrust.unsigned.length, '7: bob is an unknown account, alice (trusted key) is not');
  const db2 = await setup();
  await db2.query(`INSERT INTO github_account (login, fetched_at, keys, error) VALUES ('x', CURRENT_TIMESTAMP, 0, 'HTTP 500')`);
  r = await importBundle(db2, bundle(B4), { sourceKind: 'peer' });
  ok(r.heldForTrust && r.heldForTrust.foreign.length === 0, '7: held, but no blame while GitHub cannot be asked');
  await setCodeDistrust(db, 'fp:1', { label: 'p1', slug: 'engine', why: 'x' }); await setCodeDistrust(db, 'fp:2', { label: 'p2', slug: 'a', why: 'y' });
  await setCodeDistrust(db, 'fp:1', null);
  ok(Object.keys(await codeDistrust(db)).join() === 'fp:2', '7: restore removes one peer only');
  let o = await trustOverview(db);
  ok(o.apps[0].slug === 'engine' && o.apps[0].developers[0].trusted && o.peers['fp:2'], '7: overview lists the engine committers and the peers');
  await setDevTrust(db, 'engine', [{ dev: keyOf.alice, scope: 'none' }], { decided: false });
  o = await trustOverview(db); ok(!o.apps[0].developers[0].trusted, '7: untrusting shows');
  await setDevTrust(db, 'engine', [{ dev: keyOf.alice, scope: 'trust' }], { decided: false });
  o = await trustOverview(db); ok(o.apps[0].developers[0].trustedAll && !o.grants.some((g) => g.dev === keyOf.alice && g.app === 'engine'), '7: trusting a person is one grant for everything');
  await setDevTrust(db, 'engine', [{ dev: 'email:x@y.z', scope: 'trust' }], { decided: false });
  o = await trustOverview(db); ok(o.grants.some((g) => g.dev === 'email:x@y.z' && g.app === 'engine') && !o.grants.some((g) => g.dev === 'email:x@y.z' && g.app === '*'), '7: an unproven name is never trusted for everything');
  await db.query(`INSERT INTO dev_trust (dev, app, how) VALUES ($1, 'other', 'existing')`, [keyOf.alice]);
  await setDevTrust(db, 'engine', [{ dev: keyOf.alice, scope: 'none' }], { decided: false });
  o = await trustOverview(db); ok(!o.grants.some((g) => g.dev === keyOf.alice), '7: not trusting takes every grant back');
  await setDevTrust(db, 'no-such-app', [{ dev: keyOf.alice, scope: 'trust' }], { decided: false });
  o = await trustOverview(db); ok(o.grants.some((g) => g.dev === keyOf.alice && g.app === '*'), '7: trust in a person saves where the engine has no row yet');
  let bad = null; try { await setDevTrust(db, 'engine', [{ dev: keyOf.alice, scope: 'app' }]); } catch (x) { bad = x.message; } ok(/bad trust answer/.test(bad || ''), '7: the old per-app answer is refused');
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
