// Verify a generated app bundle's build stamp against the committed sources (#355/18/1/2, the maintainer 12-15).
// The stamp is written by local/common build/provenance.js: line 2 of the bundle is
//   /*! build-stamp {"cmd","at","repos":[{"repo","sha","edits","files","hash"}]} */
// For every repo the bundle took code from, the files it lists are read as COMMITTED (HEAD of the app repo, of
// local/common, of the engine) and hashed the same way (sha256 over sorted "<path>\0<content>\0", 12 hex). A different
// hash means the sources changed after the bundle was built: the bundle is stale.
// A repo that is not on this host (no git checkout at apps/<repo>; one dev host has no local/common, #11406) cannot be
// verified here: it is listed in `unverified` and does not refuse the push. Only a repo that IS here and differs
// (or lost a file) makes the bundle stale.
//   checkStamp({ slug, dir, bundle, root }) -> { stamped:false } | { stamped:true, problems:[...], unverified:[...], stamp }
//   CLI: node tools/bundle-stamp.mjs apps/<slug> [bundle path]   (prints the verdict per bundle)
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { basename, join, resolve, dirname } from 'path';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const show = (cwd, rev, path) => execFileSync('git', ['show', `${rev}:${path}`], { cwd, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });

function hashFiles(entries) {
  const h = createHash('sha256');
  for (const [p, c] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) { h.update(p); h.update('\0'); h.update(c); h.update('\0'); }
  return h.digest('hex').slice(0, 12);
}

export function checkStamp({ slug, dir, bundle, root = ROOT }) {
  let text;
  try { text = show(dir, 'HEAD', bundle).subarray(0, 64 << 10).toString('utf8'); } catch { return { stamped: false, missing: true }; }
  const m = /^\/\*! build-stamp (\{.*\}) \*\/$/m.exec(text.split('\n').slice(0, 3).join('\n'));
  if (!m) return { stamped: false };
  const stamp = JSON.parse(m[1]);
  const problems = [], unverified = [];
  for (const r of stamp.repos || []) {
    const where = r.repo === slug ? dir : r.repo === 'engine' ? root : join(root, 'apps', r.repo);
    if (!existsSync(join(where, '.git'))) { unverified.push(`${r.repo}@${r.sha}`); continue; }
    let now;
    try { now = hashFiles(r.files.map((p) => [p, show(where, 'HEAD', p)])); }
    catch { problems.push(`${r.repo}: a file it was built from is gone at HEAD (${r.files.join(', ')})`); continue; }
    if (now !== r.hash) problems.push(`${r.repo}: ${r.files.join(', ')} changed since the build (built at ${r.repo}@${r.sha}${r.edits ? '+edits' : ''})`);
  }
  return { stamped: true, problems, unverified, stamp };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] || '.');
  const slug = basename(dir);
  const bundles = process.argv[3] ? [process.argv[3]] : ['content/collector.bundle.js', 'parsers/bundle.js', 'dashboard/bundle.js'];
  let bad = 0;
  for (const b of bundles) {
    const r = checkStamp({ slug, dir, bundle: b });
    if (r.missing) continue;
    if (!r.stamped) { console.log(`${slug} ${b}: no build stamp`); continue; }
    console.log(`${slug} ${b}: ${r.problems.length ? 'STALE: ' + r.problems.join('; ') : 'ok'}${r.unverified.length ? ` (not on this host, unchecked: ${r.unverified.join(' ')})` : ''} (${r.stamp.cmd}, ${r.stamp.at}, ` +
      r.stamp.repos.map((x) => `${x.repo}@${x.sha}${x.edits ? '+edits' : ''}`).join(' ') + ')');
    if (r.problems.length) bad++;
  }
  process.exit(bad ? 1 : 0);
}
