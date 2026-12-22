// THE COMMIT SIGNATURE GATE (the maintainer, 12-22: "refuse unsigned app & engine commits from now on"). Both ways into the
// store (./app <slug> push and git-remote-p2p) call this before writing anything, so an unsigned commit can't reach a peer.
// Signing used to be a setting each new repo had to be given by hand; a repo without it pushed unsigned commits silently.
// TRUSTED SIGNERS ONLY (the maintainer, 12-22: "disapprove committing with an untrusted account into the p2p repos"): the
// signature must be by a key in signers/allowed_signers, for the push here and for the commit itself (the
// reference-transaction hook in tools/hooks calls `signed-gate.mjs hook`, so a branch never moves onto a refused commit).
// Before, any valid signature passed and who made it was left to the receiver.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNSIGNED_HISTORY } from '../src/shared/unsigned-history.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const run = (dir, args, opts = {}) => execFileSync('git', [...(dir ? ['-C', dir] : []), ...args],
  { encoding: 'utf8', maxBuffer: 1 << 29, stdio: [opts.input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], ...opts });
const SIGNERS = resolve(ROOT, 'signers/allowed_signers');
const cfg = (dir, key) => { try { return run(dir, ['config', '--get', key]).trim(); } catch { return ''; } };

// A repo without signing gets the engine repo's signing setup (its key path, never the key). Returns true when it signs.
export function ensureSigning(dir) {
  installHooks(dir);
  if (cfg(dir, 'commit.gpgsign') === 'true' && cfg(dir, 'user.signingkey')) return true;
  const key = cfg(ROOT, 'user.signingkey');
  if (!key || cfg(ROOT, 'gpg.format') !== 'ssh') return false;
  const signers = cfg(ROOT, 'gpg.ssh.allowedSignersFile');
  for (const [k, v] of [['gpg.format', 'ssh'], ['user.signingkey', key], ...(signers ? [['gpg.ssh.allowedSignersFile', signers]] : []), ['commit.gpgsign', 'true']]) run(dir, ['config', '--local', k, v]);
  process.stderr.write(`[signing] switched on in ${dir || 'this repo'} (it was off)\n`);
  return true;
}

// The shared hooks (tools/hooks): the commit gate and the push gates. A repo that already has its own hooksPath is left alone
// and reported. 36 of 44 app repos on one development install had none (12-22).
export function installHooks(dir) {
  const top = (() => { try { return run(dir, ['rev-parse', '--show-toplevel']).trim(); } catch { return ''; } })();
  const want = resolve(ROOT, 'tools/hooks', top === ROOT ? 'engine' : 'app'), has = cfg(dir, 'core.hooksPath');
  if (!top || has === want) return true;
  if (has) { process.stderr.write(`[signing] ${top}: core.hooksPath is ${has}, not the shared hooks: commits there are only checked on push\n`); return false; }
  run(dir, ['config', '--local', 'core.hooksPath', want]);
  return true;
}

// Which of these commits are not signed by a trusted signer: Map(sha -> why). UNSIGNED_HISTORY passes.
function untrusted(dir, shas) {
  const bad = new Map(), check = shas.filter((s) => !UNSIGNED_HISTORY.has(s));
  if (!check.length) return bad;
  // %G?: G = signed by a listed signer, U = a valid signature by a key that is not listed, N = none, B = bad.
  const out = run(dir, ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${SIGNERS}`, 'log', '--no-walk=unsorted', '--stdin', '--format=%H %G?'], { input: check.join('\n') + '\n' });
  const got = new Map(out.split('\n').filter(Boolean).map((l) => l.split(' ')));
  for (const s of check) {
    const g = got.get(s);
    if (g !== 'G') bad.set(s, g === 'N' ? 'unsigned' : g === 'U' ? 'signed by an account that is not a trusted signer' : 'signature does not verify');
  }
  return bad;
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
  for (const [sha, why] of untrusted(dir, [...fresh].filter((x) => !bad.has(x)))) bad.set(sha, why);
  return [...bad].map(([sha, status]) => ({ sha, status, subject: run(dir, ['log', '-1', '--format=%s', sha]).trim().slice(0, 70) }));
}

export function refusal(slug, bad, on) {
  return `push of '${slug}' REFUSED: ${bad.length} commit(s) not signed by a trusted signer: ${bad.slice(0, 5).map((b) => `${b.sha.slice(0, 8)} "${b.subject}" (${b.status})`).join(', ')}${bad.length > 5 ? ', …' : ''}. `
    + `Every app and engine commit must be signed by a key in signers/allowed_signers. ${on ? 'Signing is on in this repo now, so make the commit again (a never-pushed repo: remove its .git, init and commit).'
      : 'Set up an SSH signing key first: git config gpg.format ssh; git config user.signingkey <key>; git config commit.gpgsign true.'}`;
}

// THE COMMIT GATE (reference-transaction hook, state 'prepared'): stdin = "<old> <new> <ref>" lines. A branch may only move
// onto commits signed by a trusted signer; commits already on one of our branches are not judged again. Exit 1 aborts the
// ref update, so `git commit`, a merge, a pull and update-ref all fail before the branch moves.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [op, ...dirs] = process.argv.slice(2);
  if (op === 'hook') {
    const heads = readFileSync(0, 'utf8').split('\n').map((l) => l.split(' ')).filter(([, n, ref]) => ref?.startsWith('refs/heads/') && SHA.test(n) && !/^0+$/.test(n)).map(([, n]) => n);
    if (heads.length) {
      const fresh = run(null, ['rev-list', '--stdin'], { input: [...new Set(heads)].join('\n') + '\n--not\n--branches\n' }).split('\n').filter(Boolean);
      const bad = untrusted(null, fresh);
      if (bad.size) {
        process.stderr.write(`REFUSED: ${bad.size} commit(s) not signed by a trusted signer (signers/allowed_signers): ${[...bad].slice(0, 5).map(([s, w]) => `${s.slice(0, 8)} (${w})`).join(', ')}. The branch was not moved.\n`);
        process.exit(1);
      }
    }
  } else if (op === 'install') {
    for (const d of dirs) ensureSigning(resolve(d));
  } else { console.error('usage: signed-gate.mjs hook | install DIR...'); process.exit(2); }
}
