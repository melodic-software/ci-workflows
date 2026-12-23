#!/usr/bin/env bash
set -euo pipefail

subcommand="${1:-check}"

normalize_base_ref() {
  local raw="${1:-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ -z "$raw" ]]; then
    printf ''
    return 0
  fi
  if [[ "$raw" == refs/heads/* ]]; then
    local stripped="${raw#refs/heads/}"
    if [[ -z "$stripped" ]]; then
      echo "check-max-file-lines: base-ref '$raw' is not a branch; pass a branch name or refs/heads/<branch>" >&2
      return 1
    fi
    printf '%s' "$stripped"
    return 0
  fi
  if [[ "$raw" == refs/* ]]; then
    echo "check-max-file-lines: base-ref '$raw' is not a branch; pass a branch name or refs/heads/<branch>" >&2
    return 1
  fi
  printf '%s' "$raw"
}

inspect_history() {
  base_sha="$(git rev-parse --verify --quiet "$base_tracking" || true)"
  is_shallow="$(git rev-parse --is-shallow-repository)"
  is_comparable=false
  if [[ -n "$base_sha" ]] && git merge-base "$base_sha" "$head_sha" >/dev/null 2>&1; then
    is_comparable=true
  fi
  shallow_boundary=""
  if [[ "$is_shallow" == "true" ]]; then
    shallow_boundary="$(sort -- "$(git rev-parse --git-path shallow)")"
  fi
  failed_attempt=""
  if [[ -n "${RUNNER_TEMP:-}" ]]; then
    failed_attempt="$RUNNER_TEMP/ci-workflows-base-fetch/$base_ref/${base_sha:-absent}-$head_sha"
  fi
}

fail_fetch() {
  local cause="$1" fix="$2" message
  message="::error title=No base to compare with::cannot compare commit $head_sha with the base branch $base_ref: $cause. Every check that needs this comparison fails, because it cannot tell old findings from new ones. Fix: $fix. Not a fix: emptying base-ref or removing the check."
  if [[ -n "$failed_attempt" ]]; then
    mkdir -p -- "${failed_attempt%/*}"
    printf '%s\n' "$message" >"$failed_attempt"
  fi
  printf '%s\n' "$message" >&2
  exit 1
}

fetch_history() {
  local status=0
  git fetch --no-tags "$@" || status=$?
  inspect_history
  if [[ "$status" -ne 0 ]]; then
    fail_fetch "git fetch failed (exit $status)" "re-run the job. If it fails again, correct the cause that git names above, or in the first step of this job that shows this message"
  fi
}

authenticate_fetches() {
  local basic
  if [[ -n "${GIT_TOKEN:-}" ]]; then
    basic="$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"
    echo "::add-mask::$basic"
    export GIT_CONFIG_COUNT=1
    export GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
    export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
  fi
}

fail_unrelated() {
  fail_fetch "their complete histories share no commit" "recreate the branch from $base_ref, cherry-pick its own commits onto it, and push it"
}

fetch_until_comparable() {
  local depth=50 boundary_after_last_round="not fetched" depth_option=()
  if [[ -z "$base_sha" ]]; then
    if [[ "$is_shallow" == "true" ]]; then
      depth_option=("--depth=$depth")
    fi
    fetch_history "${depth_option[@]}" origin "refs/heads/$base_ref:$base_tracking"
  fi
  while [[ "$is_comparable" != "true" ]]; do
    if [[ "$is_shallow" != "true" ]]; then
      fail_unrelated
    fi
    fetch_history --depth="$depth" origin "$head_sha"
    if [[ "$is_comparable" != "true" && "$is_shallow" == "true" ]]; then
      fetch_history --depth="$depth" origin "$base_sha"
    fi
    if [[ "$is_comparable" != "true" && "$shallow_boundary" == "$boundary_after_last_round" ]]; then
      fail_unrelated
    fi
    boundary_after_last_round="$shallow_boundary"
    depth=$((depth * 2))
  done
}

case "$subcommand" in
  fetch)
    base_ref="$(normalize_base_ref "${BASE_REF:-}")"
    if [[ -z "$base_ref" ]]; then
      exit 0
    fi
    base_tracking="refs/remotes/origin/${base_ref}"
    head_sha="$(git rev-parse --verify HEAD)"
    inspect_history
    if [[ "$is_comparable" == "true" ]]; then
      exit 0
    fi
    if [[ -f "$failed_attempt" ]]; then
      cat -- "$failed_attempt" >&2
      exit 1
    fi
    authenticate_fetches
    fetch_until_comparable
    ;;
  check)
    standards_dir="${STANDARDS_DIR:-}"
    checker="${standards_dir}/components/max-file-lines/check-max-file-lines.mjs"
    if [[ ! -f "$checker" ]]; then
      echo "max-file-lines checker not found at: $checker" >&2
      exit 1
    fi
    mode="${MODE:-auto}"
    base_ref="$(normalize_base_ref "${BASE_REF:-}")"
    has_base_ref=false
    if [[ -n "$base_ref" ]] && git rev-parse --verify --quiet "refs/remotes/origin/${base_ref}" >/dev/null; then
      has_base_ref=true
    fi
    case "$mode" in
      auto)
        if [[ "$has_base_ref" == "true" ]] && git cat-file -e "refs/remotes/origin/${base_ref}:.github/max-file-lines.json" 2>/dev/null; then
          effective_mode="enforcing"
        elif [[ -f ".github/max-file-lines.json" ]]; then
          effective_mode="enforcing"
        else
          effective_mode="advisory"
        fi
        ;;
      enforcing | advisory)
        effective_mode="$mode"
        ;;
      *)
        echo "check-max-file-lines: invalid mode '$mode' (expected auto, enforcing, or advisory)" >&2
        exit 1
        ;;
    esac
    args=(--root . --mode "$effective_mode")
    if [[ -n "${REPO:-}" ]]; then
      args+=(--repo "$REPO")
    fi
    if [[ "$has_base_ref" == "true" ]]; then
      args+=(--base-ref "origin/${base_ref}")
    fi
    if [[ "${STRICT_RATCHET:-false}" == "true" ]]; then
      args+=(--strict-ratchet)
    fi
    node "$checker" "${args[@]}"
    ;;
  *)
    echo "Unknown subcommand: $subcommand" >&2
    exit 1
    ;;
esac
