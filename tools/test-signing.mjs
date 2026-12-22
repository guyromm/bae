// Tests build real git repos, and unsigned commits are refused everywhere: this makes throwaway SSH keys to sign with.
// signTests() turns signing on for every git child process of the test, through GIT_CONFIG_* in the environment.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'test-signing-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const keys = new Map();
export function testKey(who = 't') {
  if (!keys.has(who)) { const f = join(dir, who); execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', who, '-f', f]); keys.set(who, f); }
  return keys.get(who);
}
// A temp tree's own commit gate: real copies of the gate and hooks (they find their signers list from their own path) whose
// only trusted signer is a test key.
export function gateTree(T, repo, who = 't') {
  copyFileSync(join(repo, 'tools/signed-gate.mjs'), join(T, 'tools/signed-gate.mjs'));
  cpSync(join(repo, 'tools/hooks'), join(T, 'tools/hooks'), { recursive: true });
  mkdirSync(join(T, 'signers'), { recursive: true });
  writeFileSync(join(T, 'signers/allowed_signers'), `test namespaces="git" ${readFileSync(testKey(who) + '.pub', 'utf8')}`);
}
export const signArgs = (who) => ['-c', 'commit.gpgsign=true', '-c', 'gpg.format=ssh', '-c', `user.signingkey=${testKey(who)}`];
export function signTests() {
  const kv = [['commit.gpgsign', 'true'], ['gpg.format', 'ssh'], ['user.signingkey', testKey()]];
  process.env.GIT_CONFIG_COUNT = String(kv.length);
  kv.forEach(([k, v], i) => { process.env[`GIT_CONFIG_KEY_${i}`] = k; process.env[`GIT_CONFIG_VALUE_${i}`] = v; });
}
