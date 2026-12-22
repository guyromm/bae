#!/usr/bin/env bash
# publish-build.sh — record the built extension (dist/) as a commit on the engine repo's `build` branch.
#
# WHY (the maintainer 12-16: consumers saw "Update available" but its button zipped the build they already ran). A consumer
# receives the engine over P2P as SOURCE only: dist/ is not committed (two dev hosts building the same source produce
# differently hashed files, so dist/ on the source branch conflicts on every merge, and a merge that rewrites dist/ under a
# running extension reloads it with the DB open). So the built files travel on their OWN branch, refs/heads/build:
#   - one commit per build, its tree = dist/ only, its message carrying "Engine-Sha: <the source commit it was built from>";
#   - parented on the DB store's current build tip, whichever host made it, and pushed there (fast-forward only);
#   - never checked out, never merged: the working tree and the source branch are untouched (a temporary index is used).
# P2P serves the build commit whose Engine-Sha matches the engine head it serves, and a consumer's update button zips that
# build (scraper:package-consumer-zip). Published only when the built sources equal HEAD, so the Engine-Sha is truthful.
#
# Usage: tools/publish-build.sh        (build.sh runs it after a FRESH build; it pushes the commit to the DB store itself)
set -uo pipefail
cd "$(dirname "$0")/.." || exit 0
[ -f dist/manifest.json ] || { echo "[publish-build] no dist/: nothing to publish"; exit 0; }
git rev-parse -q --verify HEAD >/dev/null || exit 0
head=$(git rev-parse HEAD)
if ! git diff --quiet HEAD -- src sql public manifest.json package.json package-lock.json vite.config.js 2>/dev/null; then
  echo "[publish-build] built sources differ from HEAD ${head:0:10}: not published (commit first, then build)"
  exit 0
fi
stamp=$(cat dist/build-stamp.txt 2>/dev/null || echo unknown)
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
GIT_INDEX_FILE=$tmp git read-tree --empty
GIT_INDEX_FILE=$tmp git add -f dist
tree=$(GIT_INDEX_FILE=$tmp git write-tree)
# PARENT ON THE STORE'S BUILD TIP (12-16, #12033): each dev host builds, and the DB store also receives the other
# host's build over P2P. Parenting on our own local ref made the two lines diverge, and the next `git push local build`
# was refused as non-fast-forward. So fetch the store's build first and parent on it; the push is then a fast-forward.
git fetch -q local "+refs/heads/build:refs/remotes/local/build" 2>/dev/null || true
parent=$(git rev-parse -q --verify refs/remotes/local/build 2>/dev/null || true)
if [ -n "$parent" ] && [ "$(git log -1 --format=%B "$parent" | sed -n 's/^Engine-Sha: //p')" = "$head" ] \
   && [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then
  echo "[publish-build] build ${parent:0:10} already holds this build of ${head:0:10}"
  exit 0
fi
# SIGNED OR NOT AT ALL (12-22, #14138): consumers run what this branch carries. `git commit-tree` ignores commit.gpgsign,
# so -S is explicit; when signing fails nothing is published and the store keeps its previous build.
commit=$(printf 'build of engine %s (stamp %s)\n\nEngine-Sha: %s\nBuild-Stamp: %s\n' "${head:0:12}" "$stamp" "$head" "$stamp" \
  | git commit-tree -S "$tree" ${parent:+-p "$parent"}) && [ -n "$commit" ] \
  || { echo "[publish-build] NOT PUBLISHED: could not create the signed build commit of ${head:0:10} (check gpg.format and user.signingkey); consumers keep the previous build"; exit 0; }
# Straight to the store as a fast-forward of its build tip: no local `build` branch is kept (a local branch could only go
# sideways when the other host built last). refs/build/last remembers our latest build for inspection.
git update-ref refs/build/last "$commit"
if git push -q local "$commit:refs/heads/build" 2>/dev/null; then
  echo "[publish-build] store build -> ${commit:0:10}: dist of engine ${head:0:10} (stamp $stamp)"
else
  echo "[publish-build] push to the store refused (another build landed meanwhile?); run tools/publish-build.sh again"
fi
