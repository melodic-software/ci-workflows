#!/usr/bin/env bash
set -euo pipefail

if [[ "${ARTIFACT_DISABLED:-}" == "true" || "${GH_ARTIFACTS_DISABLED:-}" == "true" ]]; then
  exit 0
fi

kind="${ARTIFACT_KIND:?publish-github-artifact: ARTIFACT_KIND is required}"
target="${ARTIFACT_TARGET:?publish-github-artifact: ARTIFACT_TARGET is required}"
name="${ARTIFACT_NAME:?publish-github-artifact: ARTIFACT_NAME is required}"
body_file="${ARTIFACT_BODY_FILE:?publish-github-artifact: ARTIFACT_BODY_FILE is required}"
commit="${ARTIFACT_COMMIT:-}"
repo="${ARTIFACT_REPOSITORY:-}"
gh_bin="${GH_BIN:-gh}"

if [[ ! "$target" =~ ^[0-9]+$ ]]; then
  echo "publish-github-artifact: ARTIFACT_TARGET must be a positive integer, got '$target'" >&2
  exit 2
fi
if [[ ! -s "$body_file" ]]; then
  echo "::warning::publish-github-artifact: body file '$body_file' is missing or empty; skipping $kind artifact '$name'"
  exit 0
fi

case "$kind" in
  pr)
    cmd=("$gh_bin" pr-artifact publish "$target" --name "$name" --body-file "$body_file")
    [[ -n "$commit" ]] && cmd+=(--commit "$commit")
    [[ -n "$repo" ]] && cmd+=(-R "$repo")
    ;;
  issue)
    cmd=("$gh_bin" issue artifact create "$target" --name "$name" --body-file "$body_file")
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
