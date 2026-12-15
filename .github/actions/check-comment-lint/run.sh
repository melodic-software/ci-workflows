#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

fail() {
  echo "::error::check-comment-lint: $*" >&2
  exit 1
}

retry() {
  local what="$1" attempt=0 status
  shift
  while :; do
    status=0
    timeout 120 "$@" || status=$?
    ((status == 0)) && return 0
    ((++attempt < 3)) || fail "$what failed after 3 tries (exit $status)"
    echo "::warning::check-comment-lint: $what failed on try $attempt (exit $status); retrying" >&2
    sleep "$((RANDOM % (2 * attempt + 1)))"
  done
}

summary() {
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '%s\n' "$1" >>"$GITHUB_STEP_SUMMARY"
  fi
}

if [[ -z ${HEAD_SHA:-} || -z ${BASE_REF:-} ]]; then
  echo "::notice::check-comment-lint: no pull request head and base on a ${GITHUB_EVENT_NAME:-local} event; there is no change to lint."
  exit 0
fi
[[ $HEAD_SHA =~ ^[0-9a-f]{40}$ ]] || fail "head-sha '$HEAD_SHA' is not a full commit SHA"
git check-ref-format "refs/heads/$BASE_REF" || fail "base-ref '$BASE_REF' is not a branch name"

lint_url="${COMMENT_LINT_URL:-https://github.com/melodic-software/claude-code-plugins.git}"
lint_ref="${COMMENT_LINT_REF:-main}"
root="${RUNNER_TEMP:?RUNNER_TEMP is not set}/ci-workflows-comment-lint"
mkdir -p "$root"

fetch_change() {
  if [[ -n ${GIT_TOKEN:-} ]]; then
    basic="$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"
    echo "::add-mask::$basic"
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
    export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
  fi
  unset GIT_TOKEN basic

  base_tracking="refs/remotes/origin/$BASE_REF"
  head_ref=refs/ci-workflows/comment-lint-head
  refspecs=("+$HEAD_SHA:$head_ref" "+refs/heads/$BASE_REF:$base_tracking")
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
    retry "git fetch of the change and its base" git fetch -q --no-tags --depth=50 origin "${refspecs[@]}"
  else
    retry "git fetch of the change and its base" git fetch -q --no-tags origin "${refspecs[@]}"
  fi
  deepen=50
  until git merge-base "$base_tracking" "$head_ref" >/dev/null 2>&1; do
    [[ "$(git rev-parse --is-shallow-repository)" == true ]] ||
      fail "$HEAD_SHA and origin/$BASE_REF share no merge base"
    if ((deepen > 1600)); then
      retry "git fetch of the whole history" git fetch -q --no-tags --unshallow origin "${refspecs[@]}"
    else
      retry "git fetch of $deepen more commits" git fetch -q --no-tags --deepen="$deepen" origin "${refspecs[@]}"
      deepen=$((deepen * 2))
    fi
  done
}

case "${1:-}" in
  fetch)
    fetch_change
    exit 0
    ;;
  prepare | lint)
    [[ -z ${GIT_TOKEN:-} ]] || fail "the lint step must run without the fetch token"
    git merge-base "refs/remotes/origin/$BASE_REF" "$HEAD_SHA" >/dev/null 2>&1 ||
      fail "the change and origin/$BASE_REF share no merge base here; run.sh fetch runs first"
    ;;
  *) fail "usage: run.sh fetch|prepare|lint" ;;
esac

if [[ $1 == lint ]]; then
  lint_sha=${LINT_SHA:-}
  [[ $lint_sha =~ ^[0-9a-f]{40}$ ]] || fail "expected the full lint commit SHA from the prepare step"
  lint="$root/$lint_sha"
  entry="$lint/plugins/code-tidying/git-hooks/comment-lint-ci.sh"
  pins="$root/pygments-$lint_sha.txt"
  awk '/^pygments==/ { f = 1 } f { print } f && !/\\$/ { f = 0 }' "$lint/.github/requirements-ci.txt" >"$pins" 2>/dev/null || :
  grep -q '^pygments==' "$pins" || fail "the comment lint at $lint_sha pins no pygments in .github/requirements-ci.txt"
  venv="$root/venv"
  if [[ ! -x $venv/bin/python3 ]]; then
    python3 -I -m venv "$venv" || fail "could not create the comment lint virtual environment"
  fi
  export PIP_CACHE_DIR="${PIP_CACHE_DIR:-${RUNNER_TEMP%/}/ci-workflows-release-cache/pip}"
  mkdir -p -- "$PIP_CACHE_DIR"
  retry "pip install of pygments" "$venv/bin/python3" -I -m pip install --quiet --disable-pip-version-check \
    --only-binary=:all: --require-hashes --requirement "$pins"
  PATH="$venv/bin:$PATH" bash "$entry" "$HEAD_SHA" "origin/$BASE_REF"
  exit 0
fi

if [[ $lint_ref =~ ^[0-9a-f]{40}$ ]]; then
  lint_sha="$lint_ref"
else
  git check-ref-format "refs/heads/$lint_ref" || fail "lint ref '$lint_ref' is neither a full commit SHA nor a branch name"
  export WANT="refs/heads/$lint_ref"
  listing="$(retry "git ls-remote of the comment lint's $lint_ref" git --git-dir=/dev/null -c credential.helper= ls-remote "$lint_url" "$WANT")"
  lint_sha="$(awk '$2 == ENVIRON["WANT"] { print $1 }' <<<"$listing")"
  [[ $lint_sha =~ ^[0-9a-f]{40}$ ]] || fail "$lint_url has no branch $lint_ref"
fi
lint="$root/$lint_sha"
if [[ ! -d $lint ]]; then
  work="$(mktemp -d "$root/fetch.XXXXXX")"
  git -c init.defaultBranch=comment-lint init -q "$work"
  git -C "$work" remote add origin "$lint_url"
  git -C "$work" sparse-checkout set --no-cone /plugins/code-tidying/ /.github/requirements-ci.txt
  retry "git fetch of the comment lint at $lint_sha" \
    git -C "$work" -c credential.helper= fetch -q --depth 1 --no-tags --filter=blob:none origin "$lint_sha"
  retry "git checkout of the comment lint at $lint_sha" \
    git -C "$work" -c credential.helper= -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$work" rev-parse HEAD)" == "$lint_sha" ]] || fail "the fetched comment lint is not $lint_sha"
  mv -T -- "$work" "$lint"
fi
entry="$lint/plugins/code-tidying/git-hooks/comment-lint-ci.sh"
[[ -f $entry ]] || fail "the comment lint at $lint_sha has no plugins/code-tidying/git-hooks/comment-lint-ci.sh"

status=0
level="$(bash "$entry" --level "$HEAD_SHA" "origin/$BASE_REF")" || status=$?
((status == 0)) || fail "comment-lint-ci.sh --level at $lint_sha exited $status"
echo "check-comment-lint: comment lint $lint_sha, level $level at the merge base with origin/$BASE_REF" >&2
# shellcheck disable=SC2016 # The backticks are Markdown code spans.
summary "$(printf 'Comment lint: `%s` at the merge base, run from melodic-software/claude-code-plugins at [`%s`](https://github.com/melodic-software/claude-code-plugins/tree/%s).' "$level" "$lint_sha" "$lint_sha")"
case "$level" in
  off)
    echo "check-comment-lint: comment_lint is off at the merge base; nothing to lint." >&2
    exit 0
    ;;
  report | block) ;;
  *) fail "comment-lint-ci.sh --level printed '$level', not off, report or block" ;;
esac
printf 'lint-sha=%s\n' "$lint_sha" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
