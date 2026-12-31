# shellcheck shell=bash

LINKAGE_MARKER='<!-- check-contract:linkage -->'

evaluate_pr_linkage() {
  local pr_author="$1" scratch_dir="$2" response_file="$3"
  linkage_result=pass
  linkage_errors=()

  local is_exempt_author=false candidate
  if [[ -n "${EXEMPT_AUTHORS//[[:space:]]/}" && -n "$pr_author" ]]; then
    while IFS= read -r candidate; do
      candidate="${candidate#"${candidate%%[![:space:]]*}"}"
      candidate="${candidate%"${candidate##*[![:space:]]}"}"
      [[ -n "$candidate" ]] || continue
      if [[ "$candidate" == "$pr_author" ]]; then
        is_exempt_author=true
        break
      fi
      # `read` fails at end of file, so a list without a trailing newline loses its last entry:
      # https://www.gnu.org/software/bash/manual/bash.html#index-read
    done < <(printf '%s\n' "${EXEMPT_AUTHORS:-}" | tr ',' '\n')
  fi

  if [[ "${LINKAGE_MODE:-advisory}" == off ]]; then
    linkage_result=skipped
    return 0
  fi
  if [[ "$is_exempt_author" == true ]]; then
    linkage_result=exempt
    echo "::notice::check-contract: PR author \"$(escape_data "$pr_author")\" matches an exempt-authors entry; skipping the issue-linkage check."
    return 0
  fi

  # shellcheck disable=SC2310 # outside-limit: body_findings returns its own failure at each step.
  if ! body_findings "$scratch_dir" "$response_file" >"${scratch_dir}/findings.txt"; then
    linkage_result=skipped
    linkage_unchecked=true
    if [[ "${LINKAGE_MODE:-advisory}" == enforce ]]; then
      echo '::error::check-contract: gh-preflight could not check the body, so this run fails. Fix: re-run this job; if it fails again, the lines above name the cause. Not a fix: removing this check.'
      return 0
    fi
    echo '::warning::check-contract: gh-preflight could not check the body; the lines above name the cause.'
    return 0
  fi
  mapfile -t linkage_errors <"${scratch_dir}/findings.txt"
  if [[ ${#linkage_errors[@]} -gt 0 ]]; then
    linkage_result=fail
  fi
}

find_marker_comment() {
  local listing="$1"
  marker_comment_id=""
  if [[ ! -f "$listing" ]]; then
    # shellcheck disable=SC2310 # outside-limit: gh_api handles its own errexit and the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY:-}/issues/${PR_NUMBER:-}/comments" --paginate --slurp; then
      return 1
    fi
    listing="${gh_stdout:-}"
  fi
  # `--slurp` wraps every page in one outer array, so `max_by` sees all pages at once:
  # https://cli.github.com/manual/gh_api
  marker_comment_id="$(jq -r --arg marker "$LINKAGE_MARKER" \
    '[ .[][] | select((.user.type // "") == "Bot" and ((.body // "") | contains($marker))) ] | (max_by(.id).id // empty)' \
    <"$listing")"
}

upsert_marker_comment() {
  local body="$1" scratch_dir="$2" comments_file="$3"
  # shellcheck disable=SC2310 # outside-limit: find_marker_comment reports the read failure through its status.
  if ! find_marker_comment "$comments_file"; then
    return 1
  fi
  jq -n --arg body "$body" '{body: $body}' >"${scratch_dir}/comment-payload.json"
  if [[ -n "$marker_comment_id" ]]; then
    gh_api PATCH "repos/${REPOSITORY:-}/issues/comments/${marker_comment_id}" --input "${scratch_dir}/comment-payload.json"
  else
    gh_api POST "repos/${REPOSITORY:-}/issues/${PR_NUMBER:-}/comments" --input "${scratch_dir}/comment-payload.json"
  fi
}

delete_marker_comment() {
  [[ -n "$marker_comment_id" ]] || return 0
  gh_api DELETE "repos/${REPOSITORY:-}/issues/comments/${marker_comment_id}"
}

publish_linkage_comment() {
  local scratch_dir="$1" comments_file="$2"
  marker_comment_id=""
  [[ "${linkage_unchecked:-false}" == false ]] || return 0

  local comment_heading="${LINKAGE_MARKER}"$'\n\n''**PR body contract: issue linkage**'$'\n\n'
  if [[ "$linkage_result" == fail ]]; then
    local annotation_level=warning
    if [[ "${LINKAGE_MODE:-advisory}" == enforce ]]; then
      annotation_level=error
    fi
    local comment_body="${comment_heading}This PR body does not yet satisfy the issue-linkage contract:"$'\n'
    local message
    for message in "${linkage_errors[@]}"; do
      echo "::${annotation_level}::check-contract: $(escape_data "$message")"
      comment_body+=$'\n'"- ${message}"
    done
    comment_body+=$'\n\n''Edit the body and this comment updates itself on the next run.'

    best_effort 'upserting the linkage comment' upsert_marker_comment "$comment_body" "$scratch_dir" "$comments_file"
  else
    if [[ "$linkage_result" == pass ]]; then
      echo 'check-contract: the PR body satisfies the issue-linkage contract.'
    fi
    # shellcheck disable=SC2310 # false-positive: find_marker_comment returns its read failure, and the next run deletes the comment then.
    if find_marker_comment "$comments_file" 2>/dev/null && [[ -n "$marker_comment_id" ]]; then
      best_effort 'deleting the linkage comment' delete_marker_comment
    fi
  fi
}
