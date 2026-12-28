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

record_judged() {
  echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
}

scope="${COMMENT_LINT_SCOPE:-diff}"
max_findings="${COMMENT_LINT_MAX_FINDINGS:-}"
case "$scope" in
  diff | repo) ;;
  *) fail "scope '$scope' must be diff or repo" ;;
esac
if [[ ! $max_findings =~ ^([0-9]*|unlimited)$ ]]; then
  fail "max-findings '$max_findings' must be a non-negative integer or unlimited"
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

root="${RUNNER_TEMP:?RUNNER_TEMP is not set}/ci-workflows-comment-lint"
mkdir -p "$root"

resolve_engine() {
  local folder=components/lefthook/comment-lint file
  standards="${STANDARDS_DIR:?STANDARDS_DIR is not set}"
  standards_sha="${standards##*/}"
  engine="$standards/$folder"
  for file in comment-lint-ci.sh comment-lint.sh code-extensions.txt requirements.txt; do
    [[ -f $engine/$file ]] ||
      fail "melodic-software/standards at $standards_sha has no $folder/$file, which this check runs. Fix: restore that file in melodic-software/standards. Turning the comment lint off is not a fix."
  done
}

fetch_change_then_base() {
  retry "git fetch of the change" git fetch -q --no-tags "$@" origin "+$HEAD_SHA:refs/ci-workflows/comment-lint-head"
  retry "git fetch of its base" git fetch -q --no-tags "$@" origin "+refs/heads/$BASE_REF:$base_tracking"
}

fetch_change() {
  if [[ $scope == repo ]]; then
    return 0
  fi
  base_tracking="refs/remotes/origin/$BASE_REF"
  if git merge-base "$base_tracking" "$HEAD_SHA" >/dev/null 2>&1; then
    return 0
  fi
  if [[ -n ${GIT_TOKEN:-} ]]; then
    basic="$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"
    echo "::add-mask::$basic"
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
    export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
  fi
  unset GIT_TOKEN basic

  local depth=50 whole_history=2147483647
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
    fetch_change_then_base --depth="$depth"
  else
    fetch_change_then_base
  fi
  until git merge-base "$base_tracking" "$HEAD_SHA" >/dev/null 2>&1; do
    [[ "$(git rev-parse --is-shallow-repository)" == true && $depth -ne $whole_history ]] ||
      fail "$HEAD_SHA and origin/$BASE_REF share no commit, so the lint cannot tell which comments the change adds. Fix: recreate the branch from $BASE_REF, cherry-pick its own commits onto it, and push it. Not a fix: turning the comment lint off."
    depth=$((depth > 1600 ? whole_history : depth * 2))
    fetch_change_then_base --depth="$depth"
  done
}

export_head_as_committed() {
  local folder="$1" objects tree
  objects="$(git rev-parse --path-format=absolute --git-path objects)"
  tree="$(git rev-parse 'HEAD^{tree}')"
  git -c init.defaultBranch=main init -q "$folder"
  mkdir -p "$folder/.git/info"
  printf '%s\n' "$objects" >"$folder/.git/objects/info/alternates"
  printf '* -text !working-tree-encoding !filter !ident\n' >"$folder/.git/info/attributes"
  git -C "$folder" read-tree "$tree"
  git -C "$folder" checkout-index -a
}

run_repo_lint() {
  local output_file status findings scratch
  output_file="$root/repo-lint-output.txt"
  status=0
  scratch="$(mktemp -d "$root/repo-scan.XXXXXX")"
  trap 'rm -rf -- "$scratch"' RETURN
  export_head_as_committed "$scratch"
  (cd "$scratch" && AI_AGENT=ci sh "$engine/comment-lint.sh" --worktree) >"$output_file" 2>&1 || status=$?
  cat "$output_file" >&2
  findings="$(grep -cE '^.+:[0-9]+: ' "$output_file" || true)"
  if ((status > 1)) || ((status != 0 && findings == 0)); then
    fail "whole-repo scan exited $status with $findings finding(s); refusing to treat a scanner failure as clean"
  fi
  record_judged
  if [[ $max_findings == unlimited ]]; then
    echo "::notice::check-comment-lint: whole-repo scan found $findings finding(s). Findings only warn here, because this repository sets no ceiling. To block new ones, set checks.runChecks.commentLintMaxFindings in automation.json to $findings."
    return 0
  fi
  if [[ -n $max_findings ]]; then
    if ((findings <= max_findings)); then
      echo "::notice::check-comment-lint: whole-repo scan found $findings finding(s) (ratchet ceiling: $max_findings)."
      return 0
    fi
    fail "whole-repo scan found $findings finding(s), above this repository's ceiling of $max_findings. They are all the findings in the repository, not only those a change just added; each is listed above as path:line. Fix: delete listed comments, or reshape the code so that it needs none, until at most $max_findings remain. Raising commentLintMaxFindings in automation.json, a reworded comment, or a comment_lint_allow or comment_lint_exclude entry is not a fix."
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
resolve_engine

if [[ $1 == lint ]]; then
  venv="$root/venv"
  if [[ ! -x $venv/bin/python3 ]]; then
    python3 -I -m venv --without-pip "$venv" || fail "could not create the comment lint virtual environment"
  fi
  pip=(python3 -I -m pip --python "$venv/bin/python3")
  if ! "${pip[@]}" --version >/dev/null 2>&1; then
    "$venv/bin/python3" -I -m ensurepip >/dev/null || fail "could not install pip in the comment lint virtual environment"
    pip=("$venv/bin/python3" -I -m pip)
  fi
  export PIP_CACHE_DIR="${PIP_CACHE_DIR:-${RUNNER_TEMP%/}/ci-workflows-release-cache/pip}"
  mkdir -p -- "$PIP_CACHE_DIR"
  retry "pip install of pygments" "${pip[@]}" install --quiet --disable-pip-version-check \
    --only-binary=:all: --require-hashes --requirement "$engine/requirements.txt"
  export PATH="$venv/bin:$PATH"
  if [[ $scope == repo ]]; then
    run_repo_lint
    exit $?
  fi
  status=0
  bash "$engine/comment-lint-ci.sh" "$HEAD_SHA" "origin/$BASE_REF" || status=$?
  if ((status <= 1)); then record_judged; fi
  exit "$status"
fi

if [[ $scope == diff ]]; then
  git diff -z --name-only --no-renames --diff-filter=d "refs/remotes/origin/$BASE_REF...$HEAD_SHA" >"$root/changed-files"
  judged_file=""
  judged_extensions=" $(tr -s '[:space:]' ' ' <"$engine/code-extensions.txt") "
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

status=0
bt='`'
if [[ $scope == repo ]]; then
  level="$(bash "$engine/comment-lint-ci.sh" --level HEAD HEAD)" || status=$?
  ((status == 0)) || fail "comment-lint-ci.sh --level at $standards_sha exited $status"
  echo "check-comment-lint: comment lint of standards $standards_sha, scope repo, level $level at HEAD" >&2
  summary "$(printf "Comment lint (repo scope): ${bt}%s${bt} at HEAD, run from melodic-software/standards at [${bt}%s${bt}](https://github.com/melodic-software/standards/tree/%s)." "$level" "$standards_sha" "$standards_sha")"
else
  level="$(bash "$engine/comment-lint-ci.sh" --level "$HEAD_SHA" "origin/$BASE_REF")" || status=$?
  ((status == 0)) || fail "comment-lint-ci.sh --level at $standards_sha exited $status"
  echo "check-comment-lint: comment lint of standards $standards_sha, level $level at the merge base with origin/$BASE_REF" >&2
  summary "$(printf "Comment lint: ${bt}%s${bt} at the merge base, run from melodic-software/standards at [${bt}%s${bt}](https://github.com/melodic-software/standards/tree/%s)." "$level" "$standards_sha" "$standards_sha")"
fi
case "$level" in
  off)
    echo "check-comment-lint: comment_lint is off; nothing to lint." >&2
    exit 0
    ;;
  report | block) ;;
  *) fail "comment-lint-ci.sh --level printed '$level', not off, report or block" ;;
esac
printf 'level=%s\n' "$level" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
