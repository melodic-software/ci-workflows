#!/usr/bin/env bash
set -euo pipefail

subcommand="${1:-check}"

case "$subcommand" in
  fetch)
    base_ref="${BASE_REF:-}"
    if [[ -z "$base_ref" ]]; then
      exit 0
    fi
    if git rev-parse --verify --quiet "refs/remotes/origin/$base_ref" >/dev/null; then
      exit 0
    fi
    if [[ -n "${GIT_TOKEN:-}" ]]; then
      basic="$(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 -w0)"
      echo "::add-mask::$basic"
      export GIT_CONFIG_COUNT=1
      export GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
      export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
    fi
    git fetch --no-tags --depth=1 origin "refs/heads/${base_ref}:refs/remotes/origin/${base_ref}"
    ;;
  check)
    standards_dir="${STANDARDS_DIR:-}"
    checker="${standards_dir}/components/max-file-lines/check-max-file-lines.mjs"
    if [[ ! -f "$checker" ]]; then
      echo "max-file-lines checker not found at: $checker" >&2
      exit 1
    fi
    mode="${MODE:-auto}"
    has_base_ref=false
    if [[ -n "${BASE_REF:-}" ]] && git rev-parse --verify --quiet "refs/remotes/origin/${BASE_REF}" >/dev/null; then
      has_base_ref=true
    fi
    case "$mode" in
      auto)
        if [[ "$has_base_ref" == "true" ]] && git cat-file -e "refs/remotes/origin/${BASE_REF}:.github/max-file-lines.json" 2>/dev/null; then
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
      args+=(--base-ref "origin/${BASE_REF}")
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
