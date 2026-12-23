// APP DEVELOPER TRUST (#1164, the maintainer 12-20). Who wrote each app, whether that is verified, and whether the user
// trusts them:
//   - Every commit of an app's git store is read once (app_commit_sig): author, committer, and its SSH signature
//     verified with WebCrypto (src/shared/sshsig.js).
//   - A developer is VERIFIED when the commit's signing key is one a GitHub account publishes as an SSH signing key
//     (github_signing_key, fetched from api.github.com, public, no token). The developer is then 'gh:<login>'.
//     Anything else is unverified: 'key:<fingerprint>' (signed with a key no account we looked up publishes) or
//     'email:<address>' (unsigned, or a bad signature). Accounts looked up: the engine's release signer account
//     (_meta release_signers_github_user), the app manifest's "developers" (GitHub logins) and homepage owner, and
//     GitHub noreply author emails. A claim only names an account to look at: it is the key that verifies.
//   - The user trusts a developer for one app or for everything (dev_trust). An app is asked about before it is first
//     enabled (app_trust). An app already in use when this arrived keeps working: the developers in its history at that
//     moment are trusted for it (how = 'existing'), and the release signer account is trusted for everything (the engine
//     itself runs on its signature).
//   - A P2P update applies by itself only when every developer of the app at the new head is trusted for it
//     (devTrustCheck); otherwise it waits on the Apps page with what it adds (update-candidates.js).
//   - A NEW commit without a valid signature is refused whoever it names, for apps and the engine (the maintainer 12-22):
//     an email in a commit proves nothing, so trust in an 'email:' developer covers only the history already held.
import { tableSharedOverP2p } from '../shared/p2p-policy.js';
import { parseCommitMeta, inflate, bytesToStr } from './scraper-git.js';
import { verifyCommitSignature } from '../shared/sshsig.js';
import { UNSIGNED_HISTORY } from '../shared/unsigned-history.js';

const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const MAX_WALK = 20000;
const GH_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GH_REFRESH_MS = 24 * 3600e3;

async function scraperRow(db, slug) {
  const r = (await db.query(`SELECT id, scraper_id, installed_sha, enabled, COALESCE(user_disabled, 0) AS user_disabled FROM scraper WHERE id = $1`, [slug])).rows?.[0];
  if (!r) throw new Error(`app '${slug}' not installed`);
  return { ...r, scraperId: r.scraper_id || slug };
}

async function readCommit(db, scraperId, sha) {
  const hex = (await db.query(`SELECT hex(content) AS hex FROM scraper_git_object WHERE scraper_id = $1 AND sha = $2`, [scraperId, sha])).rows?.[0]?.hex;
  if (!hex) return null;
  const z = new Uint8Array(hex.length / 2);
  for (let i = 0; i < z.length; i++) z[i] = parseInt(hex.substr(i * 2, 2), 16);
  const raw = await inflate(z);
  const nul = raw.indexOf(0);
  if (!bytesToStr(raw.subarray(0, nul)).startsWith('commit ')) return null;
  return bytesToStr(raw.subarray(nul + 1));
}

function person(text, field) {
  const m = text.match(new RegExp(`^${field} (.*?) <([^>]*)> (\\d+) [-+]\\d{4}$`, 'm'));
  return m ? { name: m[1], email: m[2].toLowerCase(), time: Number(m[3]) } : { name: null, email: null, time: null };
}

// One commit's identity row, verified once and cached in app_commit_sig (null when the store does not hold it).
async function sigRow(db, scraperId, sha, cached) {
  let row = cached.get(sha);
  if (row) return row;
  const text = await readCommit(db, scraperId, sha);
  if (text == null) return null;   // a shallow store: history beyond what we hold is not counted
  const a = person(text, 'author'), c = person(text, 'committer');
  const v = await verifyCommitSignature(text, []);
  const status = v.status === 'unknown-key' || v.status === 'trusted' ? 'signed' : v.status === 'bad' ? 'bad' : 'unsigned';
  row = { scraper_id: scraperId, sha, parents: parseCommitMeta(new TextEncoder().encode(text)).parents.join(' '),
          author_name: a.name, author_email: a.email, committer_name: c.name, committer_email: c.email, time: c.time || a.time,
          status, key_b64: status === 'signed' ? v.keyB64 || null : null, fingerprint: v.fingerprint || null };
  await db.query(`INSERT OR IGNORE INTO app_commit_sig (scraper_id, sha, parents, author_name, author_email, committer_name, committer_email, time, status, key_b64, fingerprint)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [scraperId, sha, row.parents, row.author_name, row.author_email, row.committer_name, row.committer_email, row.time, row.status, row.key_b64, row.fingerprint]);
  cached.set(sha, row);
  return row;
}

async function sigCache(db, scraperId) {
  return new Map(((await db.query(`SELECT * FROM app_commit_sig WHERE scraper_id = $1`, [scraperId])).rows || []).map((r) => [r.sha, r]));
}

// Every commit reachable from `head`, verified once and cached. Returns the rows (bounded by MAX_WALK).
export async function commitSigs(db, scraperId, head, cached = null) {
  if (!SHA.test(head || '')) return [];
  cached = cached || await sigCache(db, scraperId);
  const out = []; const seen = new Set(); const stack = [head];
  while (stack.length && out.length < MAX_WALK) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    seen.add(sha);
    const row = await sigRow(db, scraperId, sha, cached);
    if (!row) continue;
    out.push(row);
    for (const p of String(row.parents || '').split(' ').filter(Boolean)) stack.push(p);
  }
  return out;
}

// GitHub accounts worth looking at for an app: claims only (the key decides).
async function candidateLogins(db, manifest, rows) {
  const s = new Set();
  const rel = (await db.query(`SELECT value FROM _meta WHERE key = 'release_signers_github_user'`)).rows?.[0]?.value;
  if (rel) s.add(rel);
  for (const d of Array.isArray(manifest?.developers) ? manifest.developers : []) s.add(String(typeof d === 'object' ? d?.github || '' : d).replace(/^@/, ''));
  const hm = String(manifest?.homepage || '').match(/^https:\/\/github\.com\/([A-Za-z0-9-]+)/);
  if (hm) s.add(hm[1]);
  for (const r of rows) for (const e of [r.author_email, r.committer_email]) {
    const m = String(e || '').match(/^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/);
    if (m) s.add(m[1]);
  }
  // Accounts the user already trusts or that were looked up before (a developer seen in another app).
  for (const r of (await db.query(`SELECT DISTINCT substr(dev, 4) AS l FROM dev_trust WHERE dev LIKE 'gh:%'`)).rows || []) s.add(r.l);
  return [...s].filter((l) => GH_LOGIN.test(l));
}

// Fetch (at most daily per account) and return key_b64 -> login for the given accounts.
export async function githubKeys(db, logins, { refresh = true } = {}) {
  if (refresh) {
    for (const login of logins) {
      const a = (await db.query(`SELECT fetched_at FROM github_account WHERE login = $1`, [login])).rows?.[0];
      if (a && Date.now() - Date.parse(String(a.fetched_at).replace(' ', 'T') + 'Z') < GH_REFRESH_MS) continue;
      let keys = null, err = null;
      try {
        const res = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}/ssh_signing_keys`, { headers: { Accept: 'application/vnd.github+json' } });
        if (res.status === 404) keys = [];
        else if (!res.ok) throw new Error(`HTTP ${res.status}`);
        else keys = (await res.json()).map((k) => ({ b64: String(k.key || '').trim().split(/\s+/)[1], title: String(k.title || '').slice(0, 100) })).filter((k) => k.b64);
      } catch (e) { err = String(e?.message || e).slice(0, 120); }
      if (keys) {
        await db.query(`DELETE FROM github_signing_key WHERE login = $1`, [login]);
        for (const k of keys) await db.query(`INSERT OR IGNORE INTO github_signing_key (login, key_b64, title) VALUES ($1, $2, $3)`, [login, k.b64, k.title]);
      }
      await db.query(`INSERT INTO github_account (login, fetched_at, keys, error) VALUES ($1, CURRENT_TIMESTAMP, $2, $3)
                      ON CONFLICT (login) DO UPDATE SET fetched_at = excluded.fetched_at, keys = CASE WHEN excluded.error IS NULL THEN excluded.keys ELSE github_account.keys END, error = excluded.error`,
        [login, keys ? keys.length : 0, err]);
    }
  }
  const map = new Map();
  for (const r of (await db.query(`SELECT login, key_b64 FROM github_signing_key`)).rows || []) map.set(r.key_b64, r.login);
  return map;
}

// The developers of an app at `head` (default: what is installed), each with verification and trust.
export async function appDevelopers(db, slug, { head = null, manifest = null, refresh = true } = {}) {
  const reg = await scraperRow(db, slug);
  const at = head || reg.installed_sha;
  const rows = await commitSigs(db, reg.scraperId, at);
  return devsOf(db, slug, rows, manifest, refresh);
}

// Group commit rows by developer (verified GitHub account, else signing key, else email), with the user's trust for `slug`.
async function devsOf(db, slug, rows, manifest, refresh) {
  const keys = await githubKeys(db, await candidateLogins(db, manifest, rows), { refresh });
  const devs = new Map();
  for (const r of rows) {
    const login = r.status === 'signed' && r.key_b64 ? keys.get(r.key_b64) : null;
    const id = login ? `gh:${login}` : r.status === 'signed' ? `key:${r.fingerprint}` : `email:${r.author_email || r.committer_email || '?'}`;
    if (!devs.has(id)) devs.set(id, { id, verified: !!login, github: login || null, names: new Set(), emails: new Set(), commits: 0, signed: 0, bad: 0, last: 0 });
    const d = devs.get(id);
    d.commits++;
    if (r.status === 'signed') d.signed++;
    if (r.status === 'bad') d.bad++;
    for (const n of [r.author_name, r.committer_name]) if (n) d.names.add(n);
    for (const e of [r.author_email, r.committer_email]) if (e) d.emails.add(e);
    d.last = Math.max(d.last, Number(r.time) || 0);
  }
  const trust = await trustRows(db, slug);
  return [...devs.values()].map((d) => ({
    ...d, names: [...d.names], emails: [...d.emails],
    label: d.github || [...d.names][0] || [...d.emails][0] || d.id,
    trusted: trust.has(`${d.id}|${slug}`) || trust.has(`${d.id}|*`),
    trustedAll: trust.has(`${d.id}|*`),
  })).sort((a, b) => b.commits - a.commits);
}

async function trustRows(db, slug) {
  return new Set(((await db.query(`SELECT dev, app FROM dev_trust WHERE app IN ($1, '*')`, [slug])).rows || []).map((r) => `${r.dev}|${r.app}`));
}

// Has the user been asked about this app? An app already in use (enabled now or switched off by the user) is recorded as
// 'existing' the first time it is looked at, with its current developers trusted for it.
export async function appTrustDecided(db, slug, devs = null) {
  const a = (await db.query(`SELECT how FROM app_trust WHERE app = $1`, [slug])).rows?.[0];
  if (a) return true;
  const reg = await scraperRow(db, slug);
  if (!(Number(reg.enabled) || Number(reg.user_disabled))) return false;
  await seedReleaseSigner(db);
  const list = devs || await appDevelopers(db, slug, { refresh: false });
  for (const d of list) await db.query(`INSERT OR IGNORE INTO dev_trust (dev, app, how) VALUES ($1, $2, 'existing')`, [d.id, slug]);
  await db.query(`INSERT OR IGNORE INTO app_trust (app, how, head) VALUES ($1, 'existing', $2)`, [slug, reg.installed_sha]);
  return true;
}

// The account that signs this engine's releases is trusted for everything (once; the user can remove it).
async function seedReleaseSigner(db) {
  const done = (await db.query(`SELECT 1 FROM _meta WHERE key = 'dev_trust_release_seeded'`)).rows?.length;
  if (done) return;
  const rel = (await db.query(`SELECT value FROM _meta WHERE key = 'release_signers_github_user'`)).rows?.[0]?.value;
  if (rel && GH_LOGIN.test(rel)) await db.query(`INSERT OR IGNORE INTO dev_trust (dev, app, how) VALUES ($1, '*', 'release-signer')`, [`gh:${rel}`]);
  await db.query(`INSERT INTO _meta (key, value) VALUES ('dev_trust_release_seeded', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [new Date().toISOString()]);
}

// The user's answers: [{ dev, scope: 'trust' | 'none' }]. Records the app as decided.
// TRUST BELONGS TO THE PERSON (the maintainer, 12-23, #1220): trusting a developer covers every app and the engine, now and
// later (one row, app '*'), and "don't trust" takes all of it back. Rows for single apps, from before this, keep counting for
// those apps until the person is trusted or not. An 'email:' name (an unsigned commit's own claim) proves nobody, so it
// never counts beyond the app it was accepted for.
export async function setDevTrust(db, slug, answers = [], { decided = true } = {}) {
  // Only an answer about ONE app needs that app to exist: a new install has no 'engine' row yet, and trust in a person must
  // still save there.
  if (decided || answers.some((a) => String(a?.dev || '').startsWith('email:'))) await scraperRow(db, slug);
  for (const a of answers) {
    const dev = String(a?.dev || '');
    if (!/^(gh|key|email):.{1,200}$/.test(dev)) throw new Error(`bad developer id '${dev}'`);
    if (!['trust', 'none'].includes(a.scope)) throw new Error(`bad trust answer '${a.scope}'`);
    const claim = dev.startsWith('email:');
    if (a.scope === 'none') { await db.query(`DELETE FROM dev_trust WHERE dev = $1 AND ($2 = 0 OR app = $3)`, [dev, claim ? 1 : 0, slug]); continue; }
    await db.query(`INSERT INTO dev_trust (dev, app, how) VALUES ($1, $2, 'user') ON CONFLICT (dev, app) DO UPDATE SET how = 'user', decided_at = CURRENT_TIMESTAMP`, [dev, claim ? slug : '*']);
    if (!claim) await db.query(`DELETE FROM dev_trust WHERE dev = $1 AND app <> '*'`, [dev]);
  }
  if (decided) {
    const head = (await db.query(`SELECT installed_sha FROM scraper WHERE id = $1`, [slug])).rows?.[0]?.installed_sha || null;
    await db.query(`INSERT INTO app_trust (app, how, head) VALUES ($1, 'prompt', $2) ON CONFLICT (app) DO UPDATE SET how = 'prompt', head = excluded.head, decided_at = CURRENT_TIMESTAMP`, [slug, head]);
  }
  return { ok: true };
}

const unsignedOf = (rows) => rows.filter((r) => r.status !== 'signed' && !UNSIGNED_HISTORY.has(r.sha))
  .map((r) => ({ sha: r.sha, status: r.status, author: r.author_email || r.author_name || '?' }));

// CODE TRUST IN A PEER (#1220, the maintainer 12-22: an install that lets untrusted commits into its repos: "we don't trust
// them and their engine either"). A trusted peer that offers a new commit which is unsigned, badly signed, or signed by a
// key nobody known publishes loses code trust: no app or engine code is taken from it until the user restores it on the
// Trust screen. Its data still syncs (that is the peer trust, not the code trust). _meta p2p_code_distrust:
// { <peer identity>: { label, at, slug, why } }.
const DISTRUST_KEY = 'p2p_code_distrust';
export async function codeDistrust(db) {
  try { return JSON.parse((await db.query(`SELECT value FROM _meta WHERE key = $1`, [DISTRUST_KEY])).rows?.[0]?.value || '{}') || {}; } catch { return {}; }
}
export async function setCodeDistrust(db, id, entry) {
  const all = await codeDistrust(db);
  if (entry) all[id] = { ...entry, at: new Date().toISOString() }; else delete all[id];
  await db.query(`INSERT INTO _meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [DISTRUST_KEY, JSON.stringify(all)]);
  return all;
}
// Developers known only by a key no GitHub account publishes and the user does not trust. Empty while a GitHub lookup is
// failing: then "unknown" may only mean "could not ask", and the update just waits.
async function foreignOf(db, devs) {
  const f = devs.filter((d) => d.id.startsWith('key:') && !d.trusted);
  if (!f.length || (await db.query(`SELECT 1 FROM github_account WHERE error IS NOT NULL LIMIT 1`)).rows?.length) return [];
  return f.map((d) => ({ id: d.id, label: d.label, commits: d.commits }));
}

// THE TRUST SCREEN (#1220): everyone who committed to the engine or an installed app, whether that is verified, and what the
// user trusts them for. `apps`: per app (and 'engine') its developers; `grants`: the dev_trust rows; `peers`: codeDistrust.
export async function trustOverview(db) {
  const slugs = ((await db.query(`SELECT id, name, enabled, installed_sha FROM scraper ORDER BY id = 'engine' DESC, id`)).rows || []);
  const apps = [];
  for (const s of slugs) {
    try {
      const devs = await appDevelopers(db, s.id, { refresh: false });
      apps.push({ slug: s.id, name: s.name || s.id, enabled: !!Number(s.enabled), head: s.installed_sha, developers: devs });
    } catch (e) { apps.push({ slug: s.id, name: s.name || s.id, error: String(e?.message || e).slice(0, 160), developers: [] }); }
  }
  const grants = (await db.query(`SELECT dev, app, how, decided_at FROM dev_trust ORDER BY dev, app`)).rows || [];
  const accounts = (await db.query(`SELECT login, fetched_at, keys, error FROM github_account ORDER BY login`)).rows || [];
  return { apps, grants, accounts, peers: await codeDistrust(db) };
}

// The commits an update to `head` would bring (not reachable from what is installed or from our own branches) that have no
// valid signature. Empty = none.
async function newUnsigned(db, slug, head) {
  const reg = await scraperRow(db, slug);
  const cached = await sigCache(db, reg.scraperId);
  const ours = ((await db.query(`SELECT sha FROM scraper_git_ref WHERE scraper_id = $1 AND ref LIKE 'refs/heads/%' AND ref NOT LIKE 'refs/heads/peers/%'`, [reg.scraperId])).rows || []).map((r) => r.sha);
  const have = new Set();
  for (const h of [reg.installed_sha, ...ours]) if (h && !have.has(h)) for (const r of await commitSigs(db, reg.scraperId, h, cached)) have.add(r.sha);
  return unsignedOf((await commitSigs(db, reg.scraperId, head, cached)).filter((r) => !have.has(r.sha)));
}

// May an update to `head` apply by itself? Only when every developer in the app's history at that head is trusted for it.
export async function devTrustCheck(db, slug, head) {
  await appTrustDecided(db, slug);
  const devs = await appDevelopers(db, slug, { head });
  const untrusted = devs.filter((d) => !d.trusted);
  const unsigned = await newUnsigned(db, slug, head);
  const foreign = await foreignOf(db, devs);
  return { slug, head, foreign, ok: devs.length > 0 && untrusted.length === 0 && unsigned.length === 0, unsigned, developers: devs, untrusted: untrusted.map((d) => ({ id: d.id, label: d.label, verified: d.verified, commits: d.commits })) };
}

// What an app shares over P2P, explained per table, from its manifest and schema files (co = checkoutScraper()).
export function appSharing(co) {
  const m = co?.manifest || {};
  const prefix = m.tablePrefix || '';
  const priv = m.private === true;
  const docOf = (table) => {
    const f = co.files?.get(`${m.schema?.dir || 'schema'}/${table}.TABLE.sql`);
    if (!f) return { doc: '', columns: [] };
    const sql = bytesToStr(f);
    const docs = [...sql.matchAll(/\/\*([\s\S]*?)\*\//g)].map((x) => x[1].trim()).join(' ');
    const body = sql.slice(sql.indexOf('(') + 1);
    const columns = [...body.matchAll(/^\s*([a-z_][a-z0-9_]*)\s+(?:TEXT|INTEGER|REAL|BLOB|NUMERIC|text|integer|real|blob|numeric)\b/gim)].map((x) => x[1]);
    return { doc: docs.replace(/\s+/g, ' ').slice(0, 1200), columns };
  };
  const tables = (Array.isArray(m.snapshotMap) ? m.snapshotMap : []).filter((s) => s?.table).map((s) => {
    const shared = tableSharedOverP2p(m, s);
    const { doc, columns } = docOf(s.table);
    return {
      table: prefix + s.table, shared, doc, columns,
      why: !shared ? (priv ? 'private app: never shared' : 'marked local-only ("p2p": false)') : 'shared with your trusted peers',
    };
  });
  return {
    usesP2p: tables.some((t) => t.shared),
    private: priv,
    code: 'The app\'s code (its git repository) is offered to other installs over P2P so they can install and update it.',
    data: tables.some((t) => t.shared)
      ? 'The tables marked shared below are exchanged with peers you trust (a shared trust group or a peer you allowed): they receive these rows from you and you receive theirs. Untrusted peers receive none of it. Raw captured traffic (r) is never shared.'
      : 'The engine shares none of this app\'s data over P2P. (That is the engine\'s P2P only: an app\'s own code can still reach the network.)',
    tables,
  };
}

// ENGINE UPDATES (#1164/1, the maintainer 12-20: "same trust dynamic as with apps should apply to engine. trusted
// developers, auto update if all new commits are from trusted"). A peer's engine bundle (importBundle) moves our engine
// only when every NEW commit in it (not reachable from anything this install already held) is by a developer trusted
// for 'engine' or for everything; otherwise it waits on Apps > Updates (_meta engine_update_pending). The first check
// trusts the developers of the engine already here (how = 'existing', like an app in use), so nothing that ran before
// is suddenly held. `held`: the shas whose history this install already had (our refs before the bundle).
export async function engineTrustSeed(db, held = []) {
  if ((await db.query(`SELECT 1 FROM app_trust WHERE app = 'engine'`)).rows?.length) return false;
  await seedReleaseSigner(db);
  const cached = await sigCache(db, 'engine');
  const rows = new Map();
  for (const h of held) for (const r of await commitSigs(db, 'engine', h, cached)) rows.set(r.sha, r);
  const devs = await devsOf(db, 'engine', [...rows.values()], null, true);
  for (const d of devs) await db.query(`INSERT OR IGNORE INTO dev_trust (dev, app, how) VALUES ($1, 'engine', 'existing')`, [d.id]);
  await db.query(`INSERT OR IGNORE INTO app_trust (app, how, head) VALUES ('engine', 'existing', $1)`, [held[0] || null]);
  return true;
}

// The developers of the given new engine commits and whether all are trusted. `commits` carries each commit's subject
// for the Updates tab (first 200).
export async function engineUpdateTrust(db, shas, held = []) {
  await engineTrustSeed(db, held);
  const cached = await sigCache(db, 'engine');
  const rows = [];
  for (const sha of shas) { const r = await sigRow(db, 'engine', sha, cached); if (r) rows.push(r); }
  const devs = await devsOf(db, 'engine', rows, null, true);
  const keys = await githubKeys(db, [], { refresh: false });
  const commits = [];
  for (const r of rows.slice().sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 200)) {
    const text = await readCommit(db, 'engine', r.sha);
    const subject = String(text || '').split('\n\n')[1]?.split('\n')[0]?.slice(0, 200) || '';
    const login = r.status === 'signed' && r.key_b64 ? keys.get(r.key_b64) : null;
    commits.push({ sha: r.sha, subject, author: r.author_name || r.author_email, time: r.time, signed: login ? `signed by ${login} ✓` : r.status });
  }
  const untrusted = devs.filter((d) => !d.trusted), unsigned = unsignedOf(rows);
  return { foreign: await foreignOf(db, devs), ok: rows.length > 0 && untrusted.length === 0 && unsigned.length === 0, unsigned, developers: devs, untrusted: untrusted.map((d) => ({ id: d.id, label: d.label, verified: d.verified, commits: d.commits })), commits, count: rows.length };
}
