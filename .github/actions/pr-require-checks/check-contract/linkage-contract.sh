# shellcheck shell=bash

LINKAGE_MARKER='<!-- check-contract:linkage -->'

section_missing_hint() {
  local section="$1" aliases="$2" alias_separator='" / "## '
  if [[ -n "$aliases" ]]; then
    printf 'Acceptable aliases: "## %s". %s\n' "${aliases//,/$alias_separator}" "$(section_guidance "$section")"
  else
    section_guidance "$section"
  fi
}

evaluate_pr_linkage() {
  local pr_author="$1" scratch_dir="$2" response_file="$3"
  linkage_result=pass
  linkage_errors=()

  local ref_hint='#N'
  local pattern_note=''
  local keyword_kind=native
  local issue_kind='GitHub issue'
  local negation_reason="GitHub's linkage parser ignores the surrounding words, so this still registers a closing reference and still auto-closes the issue when this PR merges."
  if [[ "${ISSUE_REF_PATTERN:-}" != "${DEFAULT_ISSUE_REF_PATTERN:-}" ]]; then
    ref_hint='<ref>'
    pattern_note=" Here <ref> must match this repository's issue-ref-pattern \`${ISSUE_REF_PATTERN:-}\`."
    keyword_kind=recognized
    issue_kind='tracked issue'
    negation_reason='Keyword-based closing parsers ignore the surrounding words, so this still reads as a closing reference.'
  fi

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

  # shellcheck disable=SC2310 # outside-limit: each template read in resolve_required_sections returns its own failure under inherit_errexit.
  if ! REQUIRED_SECTIONS="$(resolve_required_sections "$response_file")"; then
    echo '::error::check-contract: cannot read the required sections from the pull request template.'
    exit 1
  fi
  # shellcheck disable=SC2310 # outside-limit: resolve_section_aliases returns its own failure under inherit_errexit.
  if ! SECTION_ALIASES="$(resolve_section_aliases)"; then
    echo '::error::check-contract: cannot read body.sectionAliases from the PR convention policy.'
    exit 1
  fi
  export REQUIRED_SECTIONS SECTION_ALIASES
  local analysis="${scratch_dir}/analysis.txt"
  analyze_body <"${scratch_dir}/body.txt" >"$analysis"

  local negated_quoted="" kind text trigger
  while IFS=$'\t' read -r kind text trigger; do
    case "$kind" in
      section-missing) linkage_errors+=("Missing a \"## ${text}\" section. $(section_missing_hint "$text" "$trigger")") ;;
      section-empty) linkage_errors+=("The \"## ${text}\" section is empty. $(section_guidance "${trigger:-$text}")") ;;
      negated) negated_quoted+="${negated_quoted:+, }\"${text}\" (trigger \"${trigger}\")" ;;
      *) ;;
    esac
  done <"$analysis"

  if [[ -n "$negated_quoted" ]]; then
    linkage_errors+=("Negated closing reference (${negated_quoted}). ${negation_reason} Remove the closing keyword and use \"Refs: ${ref_hint}\" (or \"Relates to: ${ref_hint}\") on its own line instead.${pattern_note}")
  fi

  if ! grep -qxE 'closing|non-closing|no-issue' "$analysis"; then
    linkage_errors+=("Missing a ${keyword_kind} closing keyword (Closes/Fixes/Resolves ${ref_hint}). If this PR references an issue it must not close, put \"Refs: ${ref_hint}\" (or \"Relates to: ${ref_hint}\") on its own line. If it relates to no ${issue_kind} at all, state \"No linked issue\" (or \"No related issue:\") in the body instead.${pattern_note}")
  fi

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
