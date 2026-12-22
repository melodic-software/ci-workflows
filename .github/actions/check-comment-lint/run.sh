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

scope="${COMMENT_LINT_SCOPE:-diff}"
max_findings="${COMMENT_LINT_MAX_FINDINGS:-}"
case "$scope" in
  diff | repo) ;;
  *) fail "scope '$scope' must be diff or repo" ;;
esac
if [[ -n $max_findings && ! $max_findings =~ ^[0-9]+$ ]]; then
  fail "max-findings '$max_findings' must be a non-negative integer"
fi

if [[ $scope == diff ]]; then
  if [[ -z ${HEAD_SHA:-} || -z ${BASE_REF:-} ]]; then
    echo "::notice::check-comment-lint: no pull request head and base on a ${GITHUB_EVENT_NAME:-local} event; there is no change to lint."
    exit 0
  fi
  if [[ $BASE_REF == refs/heads/* ]]; then
    raw_base_ref="$BASE_REF"
    BASE_REF="${BASE_REF#refs/heads/}"
    [[ -n $BASE_REF ]] || fail "base-ref '$raw_base_ref' is not a branch name"
  elif [[ $BASE_REF == refs/* ]]; then
    fail "base-ref '$BASE_REF' is not a branch name"
  fi
  [[ $HEAD_SHA =~ ^[0-9a-f]{40}$ ]] || fail "head-sha '$HEAD_SHA' is not a full commit SHA"
  git check-ref-format "refs/heads/$BASE_REF" || fail "base-ref '$BASE_REF' is not a branch name"
fi

lint_url="${COMMENT_LINT_URL:-https://github.com/melodic-software/claude-code-plugins.git}"
lint_ref="${COMMENT_LINT_REF:-main}"
root="${RUNNER_TEMP:?RUNNER_TEMP is not set}/ci-workflows-comment-lint"
mkdir -p "$root"

fetch_change() {
  if [[ $scope == repo ]]; then
    return 0
  fi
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

run_repo_lint() {
  local venv="$1" lint="$2" entry="$3"
  local output_file status findings repo_hook scratch
  output_file="$root/repo-lint-output.txt"
  : >"$output_file"
  repo_hook="$lint/plugins/code-tidying/git-hooks/comment-lint.sh"
  status=0
  if [[ -f $repo_hook ]]; then
    scratch="$(mktemp -d "$root/repo-scan.XXXXXX")"
    trap 'rm -rf -- "$scratch"' RETURN
    git archive HEAD | tar -x -C "$scratch"
    git -C "$scratch" -c init.defaultBranch=main init -q
    git -C "$scratch" add -A
    (cd "$scratch" && PATH="$venv/bin:$PATH" AI_AGENT=ci sh "$repo_hook") >"$output_file" 2>&1 || status=$?
  else
    PATH="$venv/bin:$PATH" bash "$entry" --repo HEAD >"$output_file" 2>&1 || status=$?
  fi
  cat "$output_file" >&2
  findings="$(grep -cE '^[^[:space:]:]+:[0-9]+:' "$output_file" || true)"
  if ((status > 1)) || ((status != 0 && findings == 0)); then
    fail "whole-repo scan exited $status with $findings finding(s); refusing to treat a scanner failure as clean"
  fi
  if [[ -n $max_findings ]]; then
    if ((findings <= max_findings)); then
      echo "::notice::check-comment-lint: whole-repo scan found $findings finding(s) (ratchet ceiling: $max_findings)."
      return 0
    fi
    fail "whole-repo scan found $findings finding(s), exceeding ratchet ceiling $max_findings"
  fi
  return "$status"
}

case "${1:-}" in
  fetch)
    fetch_change
    exit 0
    ;;
  prepare | lint)
    [[ -z ${GIT_TOKEN:-} ]] || fail "the lint step must run without the fetch token"
    if [[ $scope == diff ]]; then
      git merge-base "refs/remotes/origin/$BASE_REF" "$HEAD_SHA" >/dev/null 2>&1 ||
        fail "the change and origin/$BASE_REF share no merge base here; run.sh fetch runs first"
    fi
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
  if [[ $scope == repo ]]; then
    run_repo_lint "$venv" "$lint" "$entry"
    exit $?
  fi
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

if [[ $scope == diff ]]; then
  git diff -z --name-only --no-renames --diff-filter=d "refs/remotes/origin/$BASE_REF...$HEAD_SHA" >"$root/changed-files"
  extensions="${entry%/*}/code-extensions.txt"
  [[ -f $extensions ]] || extensions="${entry%/*}/../scripts/code-extensions.txt"
  judged_file=""
  if [[ -f $extensions ]]; then
    judged_extensions=" $(tr -s '[:space:]' ' ' <"$extensions") "
    while IFS= read -r -d '' file; do
      extension="${file##*.}"
      if [[ ${file##*/} != *.* || ${judged_extensions,,} == *" ${extension,,} "* ]]; then
        judged_file="$file"
        break
      fi
    done <"$root/changed-files"
    if [[ -z $judged_file ]]; then
      echo "check-comment-lint: no changed file is of a type the comment lint reads; nothing to lint." >&2
      summary "Comment lint: no changed file is of a type it reads."
      exit 0
    fi
  fi
fi

status=0
if [[ $scope == repo ]]; then
  level="$(bash "$entry" --level HEAD HEAD)" || status=$?
  ((status == 0)) || fail "comment-lint-ci.sh --level at $lint_sha exited $status"
  echo "check-comment-lint: comment lint $lint_sha, scope repo, level $level at HEAD" >&2
  # shellcheck disable=SC2016 # The backticks are Markdown code spans.
  summary "$(printf 'Comment lint (repo scope): `%s` at HEAD, run from melodic-software/claude-code-plugins at [`%s`](https://github.com/melodic-software/claude-code-plugins/tree/%s).' "$level" "$lint_sha" "$lint_sha")"
else
  level="$(bash "$entry" --level "$HEAD_SHA" "origin/$BASE_REF")" || status=$?
  ((status == 0)) || fail "comment-lint-ci.sh --level at $lint_sha exited $status"
  echo "check-comment-lint: comment lint $lint_sha, level $level at the merge base with origin/$BASE_REF" >&2
  # shellcheck disable=SC2016 # The backticks are Markdown code spans.
  summary "$(printf 'Comment lint: `%s` at the merge base, run from melodic-software/claude-code-plugins at [`%s`](https://github.com/melodic-software/claude-code-plugins/tree/%s).' "$level" "$lint_sha" "$lint_sha")"
fi
case "$level" in
  off)
    echo "check-comment-lint: comment_lint is off; nothing to lint." >&2
    exit 0
    ;;
  report | block) ;;
  *) fail "comment-lint-ci.sh --level printed '$level', not off, report or block" ;;
esac
printf 'lint-sha=%s\n' "$lint_sha" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
