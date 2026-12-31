#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

required="${ARTIFACT_REQUIRED:-false}"

emit_published() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'published=%s\n' "$1" >>"$GITHUB_OUTPUT"
  fi
}

fail_or_skip() {
  local message="$1"
  emit_published "false"
  if [[ "$required" == "true" ]]; then
    printf '::error::publish-github-artifact: %s\n' "$message"
    exit 1
  fi
  printf '::warning::publish-github-artifact: %s\n' "$message"
  exit 0
}

if [[ "${ARTIFACT_DISABLED:-}" == "true" || "${GH_ARTIFACTS_DISABLED:-}" == "true" ]]; then
  if [[ "$required" == "true" ]]; then
    fail_or_skip "required artifact publication is blocked because GH_ARTIFACTS_DISABLED=true"
  fi
  emit_published "false"
  exit 0
fi

kind="${ARTIFACT_KIND:?publish-github-artifact: ARTIFACT_KIND is required}"
target="${ARTIFACT_TARGET:?publish-github-artifact: ARTIFACT_TARGET is required}"
name="${ARTIFACT_NAME:?publish-github-artifact: ARTIFACT_NAME is required}"
body_file="${ARTIFACT_BODY_FILE:?publish-github-artifact: ARTIFACT_BODY_FILE is required}"
artifact_type="${ARTIFACT_TYPE:-}"
commit="${ARTIFACT_COMMIT:-}"
unassociated="${ARTIFACT_UNASSOCIATED:-false}"
repo="${ARTIFACT_REPOSITORY:-}"
gh_bin="${GH_BIN:-gh}"

if [[ ! "$target" =~ ^[1-9][0-9]*$ ]]; then
  echo "publish-github-artifact: ARTIFACT_TARGET must be a positive integer, got '$target'" >&2
  exit 2
fi
if [[ ! -s "$body_file" ]]; then
  fail_or_skip "body file '$body_file' is missing or empty; skipping $kind artifact '$name'"
fi

find_existing_issue_artifact() {
  local list_out
  local -a list_cmd=("$gh_bin" issue artifact list "$target" --json "number,name,creator")
  [[ -n "$repo" ]] && list_cmd+=(-R "$repo")
  list_out="$("${list_cmd[@]}" 2>/dev/null || true)"
  [[ -n "$list_out" ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg name "$name" \
      '[.[] | select(.name == $name and ((.creator == null) or (.creator.is_bot == true) or (.creator.login // "" | endswith("[bot]")) or (.creator.login // "" | startswith("app/"))))] | sort_by(.number) | last | .number // empty' \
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
    if [[ "$unassociated" == "true" ]]; then
      if [[ -n "$commit" ]]; then
        echo "publish-github-artifact: ARTIFACT_UNASSOCIATED excludes ARTIFACT_COMMIT" >&2
        exit 2
      fi
      # Why: gh pr-artifact takes the head commit unless the empty value is explicit.
      cmd+=(--commit "")
    elif [[ -n "$commit" ]]; then
      cmd+=(--commit "$commit")
    fi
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
  fail_or_skip "$kind artifact $name failed: ${err//$'\n'/ }"
fi
emit_published "true"
exit 0
