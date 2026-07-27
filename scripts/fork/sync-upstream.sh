#!/usr/bin/env bash
# Weekly sync of the kmhari/OmniRoute fork against upstream diegosouzapw/OmniRoute.
#
# Model: fork `main` = upstream `main` + our patches, REBASED (never merged).
# Rebase keeps the fork a readable "upstream + N commits" stack, so the delta
# stays auditable and conflicts surface one patch at a time. A merge history
# would bury our commits under upstream's and make the next sync harder.
#
#   ./scripts/fork/sync-upstream.sh            # dry run: show what would change
#   ./scripts/fork/sync-upstream.sh --apply    # rebase + push
#
# Never run this in the shared main checkout — it uses a throwaway worktree.
set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-origin}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"
FORK_REMOTE="${FORK_REMOTE:-fork}"
FORK_BRANCH="${FORK_BRANCH:-main}"
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

REPO_ROOT="$(git rev-parse --show-toplevel)"
WORKTREE="$REPO_ROOT/.claude/worktrees/fork-sync"

# NEVER `git stash` here. Stash is repo-global, not per-worktree, so it can
# clobber a parallel session's uncommitted work. We use a fresh worktree instead.

git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
git fetch "$FORK_REMOTE" "$FORK_BRANCH"

MERGE_BASE="$(git merge-base "$FORK_REMOTE/$FORK_BRANCH" "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
AHEAD="$(git rev-list --count "$MERGE_BASE".."$FORK_REMOTE/$FORK_BRANCH")"
BEHIND="$(git rev-list --count "$MERGE_BASE".."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"

echo "fork/$FORK_BRANCH: $AHEAD local patch commit(s), $BEHIND commit(s) behind upstream/$UPSTREAM_BRANCH"
echo
echo "Our patches on top of upstream:"
git log --oneline "$MERGE_BASE".."$FORK_REMOTE/$FORK_BRANCH" | sed 's/^/  /'

if [[ "$BEHIND" -eq 0 ]]; then
  echo
  echo "Already up to date. Nothing to do."
  exit 0
fi

# Files our patches touch that upstream also moved this cycle == likely conflicts.
echo
echo "Upstream changes overlapping our patches (likely conflict sites):"
OURS="$(git diff --name-only "$MERGE_BASE" "$FORK_REMOTE/$FORK_BRANCH")"
THEIRS="$(git diff --name-only "$MERGE_BASE" "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
OVERLAP="$(comm -12 <(echo "$OURS" | sort) <(echo "$THEIRS" | sort) || true)"
if [[ -z "$OVERLAP" ]]; then
  echo "  (none — rebase should be clean)"
else
  echo "$OVERLAP" | sed 's/^/  /'
fi

if [[ "$APPLY" -eq 0 ]]; then
  echo
  echo "Dry run. Re-run with --apply to rebase and push."
  exit 0
fi

git worktree remove --force "$WORKTREE" 2>/dev/null || true
git worktree add --detach "$WORKTREE" "$FORK_REMOTE/$FORK_BRANCH"
trap 'git worktree remove --force "$WORKTREE" 2>/dev/null || true' EXIT

cd "$WORKTREE"
ln -sfn "$REPO_ROOT/node_modules" node_modules
git checkout -B fork-sync-tmp
git rebase "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH"

# Gate before publishing: a green rebase that breaks the patch is worse than a
# conflict, because it ships silently.
npm run typecheck:core
node --import tsx/esm --test tests/unit/request-tagging-headers.test.ts \
  tests/unit/request-tagging-persistence.test.ts

git push --force-with-lease "$FORK_REMOTE" "HEAD:$FORK_BRANCH"
echo "Pushed rebased fork/$FORK_BRANCH. Redeploy in Coolify to pick it up."
