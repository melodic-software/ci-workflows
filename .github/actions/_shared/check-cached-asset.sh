#!/usr/bin/env bash
set -euo pipefail

: "${BIN:?check-cached-asset: BIN is required}"
: "${SHA256:?check-cached-asset: SHA256 is required}"
: "${CACHE_DIR:?check-cached-asset: CACHE_DIR is required}"
: "${RUNNER_TEMP:?check-cached-asset: RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?check-cached-asset: GITHUB_OUTPUT is required}"

if [[ "${RUNNER_OS:-}" == Linux && "${RUNNER_ARCH:-}" == ARM64 && -n "${SHA256_ARM64:-}" ]]; then
  SHA256="$SHA256_ARM64"
fi

bin_dir="${RUNNER_TEMP%/}/ci-workflows/bin"
marker="${bin_dir}/.${BIN}.sha256"
cached_asset="${CACHE_DIR%/}/asset"
hit="false"

if [[ -x "${bin_dir}/${BIN}" && -f "$marker" ]] &&
  [[ "$(cat -- "$marker" 2>/dev/null || true)" == "$SHA256" ]]; then
  hit="true"
elif [[ -f "$cached_asset" ]] &&
  printf '%s  %s\n' "$SHA256" "$cached_asset" | sha256sum -c - >/dev/null 2>&1; then
  hit="true"
fi

event_name="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
github_ref="${GITHUB_REF:-}"
default_branch="${DEFAULT_BRANCH:-}"

is_default_branch="false"
if [[ -n "$default_branch" && "$github_ref" == "refs/heads/${default_branch}" ]]; then
  is_default_branch="true"
fi

is_pr_event="false"
if [[ "$event_name" == pull_request* ]]; then
  is_pr_event="true"
fi

should_restore="false"
should_save="false"
if [[ "$hit" != "true" ]]; then
  case "$event_name" in
    pull_request | merge_group | schedule)
      should_restore="true"
      ;;
    *)
      if [[ "$is_pr_event" != "true" && "$is_default_branch" == "true" ]]; then
        should_restore="true"
      fi
      ;;
  esac

  if [[ "${SAVE_CACHE:-true}" != "false" && "$is_pr_event" != "true" ]] &&
    [[ "$event_name" == "schedule" || "$is_default_branch" == "true" ]]; then
    should_save="true"
  fi
fi

printf 'hit=%s\nshould-restore=%s\nshould-save=%s\n' "$hit" "$should_restore" "$should_save" >>"$GITHUB_OUTPUT"
