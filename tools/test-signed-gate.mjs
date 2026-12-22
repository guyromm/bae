// The commit gate (#1220): with the hooks installed a branch never moves onto a commit no trusted signer signed, however it
// was made, and the push check names the same commits. Real git in a temp tree. Usage: node tools/test-signed-gate.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateTree, signArgs } from './test-signing.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..'), T = mkdtempSync(join(tmpdir(), 'signed-gate-'));
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
try {
  mkdirSync(join(T, 'tools')); gateTree(T, REPO, 'good'); symlinkSync(join(REPO, 'src'), join(T, 'src'));
  const dir = join(T, 'app'); mkdirSync(dir);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'n@x', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'n@x' };
  const g = (who, ...a) => { const r = spawnSync('git', ['-C', dir, ...(who ? signArgs(who) : ['-c', 'commit.gpgsign=false']), ...a], { encoding: 'utf8', env }); return { code: r.status, out: r.stdout.trim(), err: r.stderr }; };
  g('good', 'init', '-q', '-b', 'master');
  const { installHooks, unsignedCommits } = await import(pathToFileURL(join(T, 'tools/signed-gate.mjs')));
  ok(installHooks(dir), 'hooks installed');
  const change = (n) => { writeFileSync(join(dir, 'f'), String(n)); g('good', 'add', '-A'); };
  const head = () => g('good', 'rev-parse', 'master').out;
  change(1); ok(g('good', 'commit', '-qm', '1').code === 0, 'a trusted signer commits'); const c1 = head();
  change(2); let r = g(null, 'commit', '-qm', '2'); ok(r.code !== 0 && head() === c1 && /unsigned/.test(r.err), 'unsigned refused, branch unmoved');
  r = g('stranger', 'commit', '-qm', '2'); ok(r.code !== 0 && head() === c1 && /not a trusted signer/.test(r.err), "a stranger's valid signature refused");
  r = g(null, 'commit', '--no-verify', '-qm', '2'); ok(r.code !== 0 && head() === c1, '--no-verify does not skip it');
  const u = g(null, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'u').out;
  ok(g('good', 'update-ref', 'refs/heads/master', u).code !== 0 && head() === c1, 'update-ref refused');
  ok(g('good', 'update-ref', 'refs/remotes/p/master', u).code === 0, 'a fetched ref is stored');
  ok(g('good', 'merge', '-q', '--ff-only', 'refs/remotes/p/master').code !== 0 && head() === c1, 'and never merged');
  change(3); ok(g('good', 'commit', '-qm', '3').code === 0, 'a trusted commit still works after refusals');
  ok(g('good', 'branch', 'b2').code === 0, 'a branch at an existing commit');
  const s = g('stranger', 'commit-tree', '-S', 'HEAD^{tree}', '-p', 'HEAD', '-m', 's').out;
  const why = (h) => unsignedCommits(dir, [h], []).map((b) => b.status).join();
  ok(why(head()) === '', 'push check: clean history passes');
  ok(why(u) === 'unsigned', `push check: unsigned (${why(u)})`);
  ok(/not a trusted signer/.test(why(s)), `push check: stranger (${why(s)})`);
} finally { rmSync(T, { recursive: true, force: true }); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
