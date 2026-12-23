#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

if [[ "${ARTIFACT_DISABLED:-}" == "true" || "${GH_ARTIFACTS_DISABLED:-}" == "true" ]]; then
  exit 0
fi

kind="${ARTIFACT_KIND:?publish-github-artifact: ARTIFACT_KIND is required}"
target="${ARTIFACT_TARGET:?publish-github-artifact: ARTIFACT_TARGET is required}"
name="${ARTIFACT_NAME:?publish-github-artifact: ARTIFACT_NAME is required}"
body_file="${ARTIFACT_BODY_FILE:?publish-github-artifact: ARTIFACT_BODY_FILE is required}"
artifact_type="${ARTIFACT_TYPE:-}"
commit="${ARTIFACT_COMMIT:-}"
repo="${ARTIFACT_REPOSITORY:-}"
gh_bin="${GH_BIN:-gh}"

if [[ ! "$target" =~ ^[1-9][0-9]*$ ]]; then
  echo "publish-github-artifact: ARTIFACT_TARGET must be a positive integer, got '$target'" >&2
  exit 2
fi
if [[ ! -s "$body_file" ]]; then
  echo "::warning::publish-github-artifact: body file '$body_file' is missing or empty; skipping $kind artifact '$name'"
  exit 0
fi

find_existing_issue_artifact() {
  local list_out
  local -a list_cmd=("$gh_bin" issue artifact list "$target" --json "number,name")
  [[ -n "$repo" ]] && list_cmd+=(-R "$repo")
  list_out="$("${list_cmd[@]}" 2>/dev/null || true)"
  [[ -n "$list_out" ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg name "$name" \
      '[.[] | select(.name == $name)] | sort_by(.number) | last | .number // empty' \
      <<<"$list_out" 2>/dev/null || true
  fi
}

case "$kind" in
  pr)
    if [[ -n "$artifact_type" && "$artifact_type" != "generic" && "$artifact_type" != "embedded_html" ]]; then
      echo "publish-github-artifact: unsupported PR ARTIFACT_TYPE '$artifact_type' (expected generic or embedded_html)" >&2
      exit 2
    fi
    cmd=("$gh_bin" pr-artifact publish "$target" --name "$name" --body-file "$body_file")
    [[ -n "$artifact_type" ]] && cmd+=(--type "$artifact_type")
    [[ -n "$commit" ]] && cmd+=(--commit "$commit")
    [[ -n "$repo" ]] && cmd+=(-R "$repo")
    ;;
  issue)
    if [[ -n "$artifact_type" && "$artifact_type" != "generic" && "$artifact_type" != "plan" && "$artifact_type" != "embedded_html" ]]; then
      echo "publish-github-artifact: unsupported issue ARTIFACT_TYPE '$artifact_type' (expected generic, plan, or embedded_html)" >&2
      exit 2
    fi
    existing_num="$(find_existing_issue_artifact)"
    if [[ "$existing_num" =~ ^[0-9]+$ ]]; then
      cmd=("$gh_bin" issue artifact edit "$target" "$existing_num" --body-file "$body_file")
    else
      cmd=("$gh_bin" issue artifact create "$target" --name "$name" --body-file "$body_file")
      [[ -n "$artifact_type" ]] && cmd+=(--type "$artifact_type")
    fi
    [[ -n "$repo" ]] && cmd+=(-R "$repo")
    ;;
  *)
    echo "publish-github-artifact: unsupported ARTIFACT_KIND '$kind' (expected pr or issue)" >&2
    exit 2
    ;;
esac

if ! err="$("${cmd[@]}" 2>&1)"; then
  printf '::warning::publish-github-artifact: %s artifact %s skipped: %s\n' "$kind" "$name" "${err//$'\n'/ }"
fi
exit 0
