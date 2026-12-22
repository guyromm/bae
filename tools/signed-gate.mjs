// THE COMMIT SIGNATURE GATE (the maintainer, 12-22: "refuse unsigned app & engine commits from now on"). Both ways into the
// store (./app <slug> push and git-remote-p2p) call this before writing anything, so an unsigned commit can't reach a peer.
// Signing used to be a setting each new repo had to be given by hand; a repo without it pushed unsigned commits silently.
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNSIGNED_HISTORY } from '../src/shared/unsigned-history.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const run = (dir, args, opts = {}) => execFileSync('git', [...(dir ? ['-C', dir] : []), ...args],
  { encoding: 'utf8', maxBuffer: 1 << 29, stdio: [opts.input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], ...opts });
const cfg = (dir, key) => { try { return run(dir, ['config', '--get', key]).trim(); } catch { return ''; } };

// A repo without signing gets the engine repo's signing setup (its key path, never the key). Returns true when it signs.
export function ensureSigning(dir) {
  if (cfg(dir, 'commit.gpgsign') === 'true' && cfg(dir, 'user.signingkey')) return true;
  const key = cfg(ROOT, 'user.signingkey');
  if (!key || cfg(ROOT, 'gpg.format') !== 'ssh') return false;
  const signers = cfg(ROOT, 'gpg.ssh.allowedSignersFile');
  for (const [k, v] of [['gpg.format', 'ssh'], ['user.signingkey', key], ...(signers ? [['gpg.ssh.allowedSignersFile', signers]] : []), ['commit.gpgsign', 'true']]) run(dir, ['config', '--local', k, v]);
  process.stderr.write(`[signing] switched on in ${dir || 'this repo'} (it was off)\n`);
  return true;
}

// Commits reachable from `heads` that are neither signed nor in UNSIGNED_HISTORY: [{ sha, status, subject }]. Every commit
// must carry a signature; those not in `known` (already checked when they entered the store) are also verified. onlyFresh:
// look at those alone (an old side branch already in the store is not re-judged).
export function unsignedCommits(dir, heads, known = [], onlyFresh = false) {
  heads = heads.filter((h) => SHA.test(h)); if (!heads.length) return [];
  const has = known.filter((s) => SHA.test(s) && (() => { try { run(dir, ['cat-file', '-e', `${s}^{commit}`]); return true; } catch { return false; } })());
  const all = run(dir, ['rev-list', '--stdin'], { input: heads.join('\n') + '\n' }).split('\n').filter(Boolean);
  const fresh = new Set(run(dir, ['rev-list', '--stdin'], { input: [...heads, ...has.map((s) => '^' + s)].join('\n') + '\n' }).split('\n').filter(Boolean));
  if (onlyFresh && !fresh.size) return [];
  const bad = new Map();
  let cur = null, inHead = false, signed = false;
  const done = () => { if (cur && !signed && !UNSIGNED_HISTORY.has(cur)) bad.set(cur, 'unsigned'); };
  for (const line of run(dir, ['log', '--no-walk=unsorted', '--stdin', '--format=raw'], { input: (onlyFresh ? [...fresh] : all).join('\n') + '\n' }).split('\n')) {
    const m = /^commit ([0-9a-f]{40,64})/.exec(line);
    if (m) { done(); cur = m[1]; inHead = true; signed = false; }
    else if (line === '') inHead = false;
    else if (inHead && line.startsWith('gpgsig')) signed = true;
  }
  done();
  const check = [...fresh].filter((s) => !bad.has(s) && !UNSIGNED_HISTORY.has(s));
  if (check.length) {
    // %G?: G = a listed signer, U = a valid signature by a key not listed here (who that is, is the receiver's trust check).
    const out = run(dir, ['-c', `gpg.ssh.allowedSignersFile=${resolve(ROOT, 'signers/allowed_signers')}`, 'log', '--no-walk=unsorted', '--stdin', '--format=%H %G?'], { input: check.join('\n') + '\n' });
    const ok = new Set(out.split('\n').filter((l) => /^[0-9a-f]+ [GU]$/.test(l)).map((l) => l.split(' ')[0]));
    for (const s of check) if (!ok.has(s)) bad.set(s, 'signature does not verify');
  }
  return [...bad].map(([sha, status]) => ({ sha, status, subject: run(dir, ['log', '-1', '--format=%s', sha]).trim().slice(0, 70) }));
}

export function refusal(slug, bad, on) {
  return `push of '${slug}' REFUSED: ${bad.length} commit(s) not signed: ${bad.slice(0, 5).map((b) => `${b.sha.slice(0, 8)} "${b.subject}" (${b.status})`).join(', ')}${bad.length > 5 ? ', …' : ''}. `
    + `Every app and engine commit must be signed. ${on ? 'Signing is on in this repo now, so make the commit again (a never-pushed repo: remove its .git, init and commit).'
      : 'Set up an SSH signing key first: git config gpg.format ssh; git config user.signingkey <key>; git config commit.gpgsign true.'}`;
}
