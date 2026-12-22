// Tests build real git repos, and unsigned commits are refused everywhere: this makes throwaway SSH keys to sign with.
// signTests() turns signing on for every git child process of the test, through GIT_CONFIG_* in the environment.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'test-signing-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const keys = new Map();
export function testKey(who = 't') {
  if (!keys.has(who)) { const f = join(dir, who); execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', who, '-f', f]); keys.set(who, f); }
  return keys.get(who);
}
export const signArgs = (who) => ['-c', 'commit.gpgsign=true', '-c', 'gpg.format=ssh', '-c', `user.signingkey=${testKey(who)}`];
export function signTests() {
  const kv = [['commit.gpgsign', 'true'], ['gpg.format', 'ssh'], ['user.signingkey', testKey()]];
  process.env.GIT_CONFIG_COUNT = String(kv.length);
  kv.forEach(([k, v], i) => { process.env[`GIT_CONFIG_KEY_${i}`] = k; process.env[`GIT_CONFIG_VALUE_${i}`] = v; });
}
