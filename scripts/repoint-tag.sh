#!/usr/bin/env bash
# Push the current branch, then move (repoint) a release tag to the new HEAD
# and force-push it so the `release.yml` workflow (on: push tags v*.*.*) rebuilds.
#
# ONLY for a tag whose release never went out (the build or a gate failed, so no
# release or only a draft exists). A published release is immutable: users and
# installed apps have already seen its files, so this script REFUSES to move a
# tag that has a published GitHub release, whatever the flags. Release a new
# version instead (RELEASE_GUIDE.md, section 5: "Never re-tag").
#
# Usage:
#   bash scripts/repoint-tag.sh <tag> [--commit-msg "msg"] [--yes] [--dry-run]
#                                     [--repo <owner>/<name>] [--assume-no-release]
#                                     [--skip-config-check]
#
# Examples:
#   bash scripts/repoint-tag.sh v0.1.3 --commit-msg "fix(clippy): ..." --yes
#   bash scripts/repoint-tag.sh v0.1.3 --dry-run
#   npm run release:repoint -- v0.1.3 --commit-msg "fix(clippy): ..." --yes
#
# Steps:
#   0. Ask GitHub (read-only: GET /repos/<repo>/releases/tags/<tag>, with curl)
#      whether the tag has a release. A published (non-draft) release: refused.
#      No release, or a draft (a failed publish left it; the next run deletes
#      and recreates it): allowed. The answer cannot be had (offline, rate
#      limit, origin is not on GitHub): refused, unless --assume-no-release
#      says you checked that no release exists for the tag. --assume-no-release
#      never overrides a release GitHub reports as published. GITHUB_TOKEN or
#      GH_TOKEN, when set, is sent so drafts are visible too.
#   0b. Ask whether the release run would pass its signing preflight
#      (scripts/release/check-release-config.mjs --config-only: the secrets and
#      settings the run needs, by name, read-only). A run that would fail is
#      refused here instead of after the tag moved. If the check cannot run (no
#      token, offline), refused too; --skip-config-check overrides that, after
#      you checked RELEASE_GUIDE.md section 1 yourself.
#   1. Commit changes to TRACKED files (if any) using --commit-msg. Untracked
#      files are never added: `git add` them first if they belong in the release.
#   2. Push current branch to origin.
#   3. Recreate the annotated tag on HEAD and force-push it in place. The remote
#      tag is updated by one push, never deleted first, so a failed push leaves
#      the old release tag exactly where it was.
#
# --repo names the GitHub repository (default: parsed from the origin URL).
# --dry-run prints every command that would change the repository or the remote
# instead of running it (the release check still runs).
set -euo pipefail

TAG="${1:-}"
COMMIT_MSG="chore: repoint ${TAG}"
ASSUME_YES=0
DRY_RUN=0
ASSUME_NO_RELEASE=0
SKIP_CONFIG_CHECK=0
REPO=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

shift || true
while [ "$#" -gt 0 ]; do
  case "$1" in
    --commit-msg)
      COMMIT_MSG="${2:-$COMMIT_MSG}"
      shift 2
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --assume-no-release)
      ASSUME_NO_RELEASE=1
      shift
      ;;
    --skip-config-check)
      SKIP_CONFIG_CHECK=1
      shift
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$TAG" ]; then
  echo "Usage: bash scripts/repoint-tag.sh <tag> [--commit-msg \"msg\"] [--yes] [--dry-run] [--repo owner/name] [--assume-no-release] [--skip-config-check]" >&2
  exit 1
fi

# Run a command that changes the repository or the remote, or just show it.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

BRANCH="$(git branch --show-current)"
if [ -z "$BRANCH" ]; then
  echo "Detached HEAD; checkout a branch first." >&2
  exit 1
fi

echo "Branch: $BRANCH"
echo "Tag:    $TAG"

# 0. Is there a published release for this tag? Prints none | draft | published | unknown:<why>.
release_state() {
  local repo="$1" tag="$2" body code token
  command -v curl >/dev/null 2>&1 || { echo "unknown:curl is not installed"; return; }
  body="$(mktemp)"
  token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
  local args=(-sS --max-time 20 -o "$body" -w '%{http_code}' -H 'Accept: application/vnd.github+json')
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  if ! code="$(curl "${args[@]}" "https://api.github.com/repos/$repo/releases/tags/$tag")"; then
    rm -f "$body"
    echo "unknown:the GitHub API could not be reached"
    return
  fi
  case "$code" in
    404) echo "none" ;;
    200)
      if grep -Eq '"draft"[[:space:]]*:[[:space:]]*true' "$body"; then
        echo "draft"
      elif grep -Eq '"draft"[[:space:]]*:[[:space:]]*false' "$body"; then
        echo "published"
      else
        echo "unknown:the GitHub API answered without a draft flag"
      fi
      ;;
    *) echo "unknown:the GitHub API answered HTTP $code" ;;
  esac
  rm -f "$body"
}

if [ -z "$REPO" ]; then
  origin_url="$(git remote get-url origin 2>/dev/null || true)"
  REPO="$(printf '%s' "$origin_url" | sed -nE 's#^(https://|ssh://git@|git@)github\.com[:/]([^/]+/[^/]+)$#\2#p' | sed 's/\.git$//')"
fi
if [ -n "$REPO" ] && ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
  echo "--repo must be <owner>/<name>, not '$REPO'." >&2
  exit 1
fi
if [ -n "$REPO" ]; then
  STATE="$(release_state "$REPO" "$TAG")"
else
  STATE="unknown:origin is not a GitHub repository (pass --repo <owner>/<name>)"
fi
case "$STATE" in
  published)
    echo "REFUSED: $TAG has a published GitHub release in $REPO. A published release is never" >&2
    echo "re-tagged: users and installed apps have already seen it. Release a new version." >&2
    exit 1
    ;;
  none) echo "Release: none for $TAG in $REPO (allowed)." ;;
  draft) echo "Release: only a draft for $TAG in $REPO (never published; allowed)." ;;
  unknown:*)
    reason="${STATE#unknown:}"
    if [ "$ASSUME_NO_RELEASE" -ne 1 ]; then
      echo "REFUSED: could not confirm that $TAG has no published release ($reason)." >&2
      echo "If you have checked that no release exists for $TAG, re-run with --assume-no-release." >&2
      exit 1
    fi
    echo "Release state unknown ($reason); continuing because --assume-no-release was given."
    ;;
esac

# 0b. Would the release run pass its preflight? Moving the tag starts that run; a missing
# secret used to show only there, after the move (v0.2.4: three moves).
if [ "$SKIP_CONFIG_CHECK" -eq 1 ]; then
  echo "Release configuration check skipped (--skip-config-check)."
else
  check_args=("$TAG" --config-only)
  [ -n "$REPO" ] && check_args+=(--repo "$REPO")
  if command -v node >/dev/null 2>&1; then
    set +e
    node "$SCRIPT_DIR/release/check-release-config.mjs" "${check_args[@]}"
    check_status=$?
    set -e
  else
    echo "node is not installed." >&2
    check_status=2
  fi
  case "$check_status" in
    0) ;;
    1)
      echo "REFUSED: the release run for $TAG would fail (problems above). Fix them, then re-run;" >&2
      echo "nothing was committed, pushed or tagged." >&2
      exit 1
      ;;
    *)
      echo "REFUSED: the release configuration could not be checked (see above). Re-run with" >&2
      echo "--skip-config-check once you have checked RELEASE_GUIDE.md section 1 yourself." >&2
      exit 1
      ;;
  esac
fi

# 1. Commit tracked changes if needed. `git add -A` would also sweep in every
# untracked file (local config, generated output) and ship it in the release.
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Working tree dirty — committing changes to tracked files..."
  run git add -u
  run git commit -m "$COMMIT_MSG"
else
  echo "Working tree clean — nothing to commit."
fi
UNTRACKED="$(git ls-files --others --exclude-standard)"
if [ -n "$UNTRACKED" ]; then
  echo "Note: untracked files are NOT included (git add them first if they belong in the release):"
  echo "$UNTRACKED" | head -20 | sed 's/^/  /'
fi

# 2. Sync tags, show where the tag points now.
git fetch origin --tags --prune --force
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Tag $TAG currently -> $(git rev-parse "$TAG")" "(target: $(git rev-parse "$TAG^{}"))"
else
  echo "Local tag $TAG does not exist yet."
fi
echo "HEAD is $(git rev-parse HEAD)"

if [ "$ASSUME_YES" -ne 1 ] && [ "$DRY_RUN" -ne 1 ]; then
  printf "Push branch %s, then MOVE tag %s to HEAD? [y/N] " "$BRANCH" "$TAG"
  read -r reply
  case "$reply" in
    [yY][eE][sS]|[yY]) ;;
    *) echo "Aborted."; exit 1 ;;
  esac
fi

# 3. Push branch.
run git push origin "$BRANCH"

# 4. Repoint tag: recreate the annotated tag on HEAD and force-push it in place.
# Preserve the previous annotation message when possible.
PREV_MSG=""
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  PREV_MSG="$(git tag -l --format='%(contents)' "$TAG" || true)"
fi
if [ -z "$PREV_MSG" ]; then
  PREV_MSG="$TAG"
fi

run git tag -f -a "$TAG" -m "$PREV_MSG"
run git push --force origin "refs/tags/$TAG"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry run complete: nothing was committed, pushed or tagged."
else
  echo "Done: branch $BRANCH pushed, tag $TAG now -> $(git rev-parse "$TAG^{}")."
  echo "The release workflow will rebuild from the moved tag."
fi
