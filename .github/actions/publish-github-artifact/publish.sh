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
attachments=()
while IFS= read -r attachment; do
  [[ -z "$attachment" ]] || attachments+=("$attachment")
done <<<"${ARTIFACT_ATTACH:-}"
repo_args=()
[[ -z "$repo" ]] || repo_args=(-R "$repo")

if [[ ! "$target" =~ ^[1-9][0-9]*$ ]]; then
  echo "publish-github-artifact: ARTIFACT_TARGET must be a positive integer, got '$target'" >&2
  exit 2
fi
if [[ ! -s "$body_file" ]]; then
  fail_or_skip "body file '$body_file' is missing or empty; skipping $kind artifact '$name'"
fi

find_existing_issue_artifact() {
  local list_out
  list_out="$("$gh_bin" issue artifact list "$target" --json "number,name,creator" "${repo_args[@]}" 2>/dev/null || true)"
  [[ -n "$list_out" ]] || return 0
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg name "$name" \
      '[.[] | select(.name == $name and ((.creator == null) or (.creator.is_bot == true) or (.creator.login // "" | endswith("[bot]")) or (.creator.login // "" | startswith("app/"))))] | sort_by(.number) | last | .number // empty' \
      <<<"$list_out" 2>/dev/null || true
  fi
}

upload_answer() {
  local file="$1" type answer
  case "$file" in
    *.webm) type=video/webm ;;
    *.mp4) type=video/mp4 ;;
    *.png) type=image/png ;;
    *) type=image/jpeg ;;
  esac
  if answer="$("$gh_bin" api --include --silent --method POST \
    "repos/$repo/pulls/$target/artifacts/attachment-uploads" -f "name=${file##*/}" \
    -F "size=$(wc -c <"$file")" -f "content_type=$type" 2>&1)"; then
    printf 'GitHub allows the upload of %s when asked again' "${file##*/}"
  else
    printf 'GitHub answers a request to upload %s: ' "${file##*/}"
    grep -iE '^(HTTP/|X-Accepted-GitHub-Permissions:|gh: )' <<<"${answer//$'\r'/}" || printf '%s' "$answer"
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
    for attachment in "${attachments[@]}"; do
      cmd+=(--attach "$attachment")
    done
    if [[ "$unassociated" == "true" ]]; then
      cmd+=(--commit "")
    elif [[ -n "$commit" ]]; then
      cmd+=(--commit "$commit")
    fi
    ;;
  issue)
    if [[ ${#attachments[@]} -gt 0 ]]; then
      echo "publish-github-artifact: ARTIFACT_ATTACH works only for a pull request" >&2
      exit 2
    fi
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
    ;;
  *)
    echo "publish-github-artifact: unsupported ARTIFACT_KIND '$kind' (expected pr or issue)" >&2
    exit 2
    ;;
esac

if ! err="$("${cmd[@]}" "${repo_args[@]}" 2>&1)"; then
  [[ ${#attachments[@]} -eq 0 ]] || err+=$'.\n'"$(upload_answer "${attachments[0]}")"
  fail_or_skip "$kind artifact $name failed: ${err//$'\n'/ }"
fi
emit_published "true"
if [[ "$kind" == "pr" && "$unassociated" == "true" && -n "$commit" ]] &&
  ! err="$("$gh_bin" pr-artifact edit "$target" "$name" --commit "$commit" "${repo_args[@]}" 2>&1)"; then
  printf '::warning::publish-github-artifact: %s\n' \
    "$kind artifact $name is published, but without its commit $commit: ${err//$'\n'/ }"
fi
exit 0
