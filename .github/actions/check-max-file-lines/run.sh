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

case "$subcommand" in
  fetch)
    base_ref="$(normalize_base_ref "${BASE_REF:-}")"
    if [[ -z "$base_ref" ]]; then
      exit 0
    fi
    base_tracking="refs/remotes/origin/${base_ref}"
    has_base_ref=false
    if git rev-parse --verify --quiet "$base_tracking" >/dev/null; then
      has_base_ref=true
    fi
    is_shallow="$(git rev-parse --is-shallow-repository)"
    if [[ "$has_base_ref" == "true" ]] && {
      [[ "$is_shallow" != "true" ]] || git merge-base "$base_tracking" HEAD >/dev/null 2>&1
    }; then
      exit 0
    fi
    if [[ -n "${GIT_TOKEN:-}" ]]; then
      basic="$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"
      echo "::add-mask::$basic"
      export GIT_CONFIG_COUNT=1
      export GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
      export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
    fi
    base_refspec="refs/heads/${base_ref}:${base_tracking}"
    if [[ "$has_base_ref" != "true" ]]; then
      if [[ "$is_shallow" == "true" ]]; then
        git fetch --no-tags --depth=50 origin "$base_refspec"
      else
        git fetch --no-tags origin "$base_refspec"
      fi
    fi
    if [[ "$(git rev-parse --is-shallow-repository)" == "true" ]] && ! git merge-base "$base_tracking" HEAD >/dev/null 2>&1; then
      head_refspec=""
      pull_ref="$(git for-each-ref --count=1 --points-at=HEAD --format='%(refname)' refs/remotes/pull || true)"
      if [[ -n "$pull_ref" ]]; then
        head_refspec="refs/${pull_ref#refs/remotes/}"
      else
        while IFS= read -r remote_ref; do
          if [[ -n "$remote_ref" && "$remote_ref" != "$base_tracking" && "$remote_ref" != "refs/remotes/origin/HEAD" ]]; then
            head_refspec="refs/heads/${remote_ref#refs/remotes/origin/}"
            break
          fi
        done < <(git for-each-ref --points-at=HEAD --format='%(refname)' refs/remotes/origin)
        if [[ -z "$head_refspec" ]]; then
          head_branch="$(git symbolic-ref -q HEAD 2>/dev/null || true)"
          if [[ -n "$head_branch" ]]; then
            head_refspec="$head_branch"
          elif [[ -n "${GITHUB_REF:-}" && "$GITHUB_REF" == refs/* ]]; then
            head_refspec="$GITHUB_REF"
          else
            head_refspec="$(git rev-parse HEAD)"
          fi
        fi
      fi
      if git rev-parse --verify --quiet HEAD >/dev/null && ! git rev-parse --verify --quiet HEAD^ >/dev/null; then
        git fetch --no-tags --depth=50 origin "$(git rev-parse HEAD)" ||
          echo "check-max-file-lines: the server refused the tested commit; deepening from ${head_refspec} instead"
      fi
      deepen=50
      while [[ "$(git rev-parse --is-shallow-repository)" == "true" ]] && ! git merge-base "$base_tracking" HEAD >/dev/null 2>&1; do
        if ((deepen > 1600)); then
          break
        fi
        if [[ -n "$head_refspec" ]]; then
          git fetch --no-tags --deepen="$deepen" origin "$base_refspec" "$head_refspec" ||
            git fetch --no-tags --deepen="$deepen" origin "$base_refspec" ||
            break
        else
          git fetch --no-tags --deepen="$deepen" origin "$base_refspec" || break
        fi
        deepen=$((deepen * 2))
      done
    fi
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
