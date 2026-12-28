# shellcheck shell=bash

# A merge group also merges every pull request ahead of it, so title, do-not-merge, and hold are read for each of them:
# https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
check_merge_queue_contract() {
  local response_file="$1" scratch_dir="$2" branch="$3" dnm_fix="$4" hold_fix="$5"
  local queue_entries_json="${scratch_dir}/queue-entries.json"
  local entry_pos entry_number entry_title entry_problem dnm_pos dnm_number held_pos held_number

  if jq -e --argjson number "${PR_NUMBER:-0}" '
    .data.repository.mergeQueue.entries
    | select(type == "object" and (.totalCount | type) == "number" and (.nodes | type) == "array"
        and .totalCount == (.nodes | length)
        and all(.nodes[]; (.position | type) == "number" and (.position | floor == .) and .position >= 1
          and (.pullRequest | type) == "object"
          and (.pullRequest.number | type) == "number" and (.pullRequest.number | floor == .) and .pullRequest.number >= 1
          and (.pullRequest.title | type) == "string"
          and (.pullRequest.labels.totalCount | type) == "number" and (.pullRequest.labels.nodes | type) == "array"
          and .pullRequest.labels.totalCount == (.pullRequest.labels.nodes | length)
          and all(.pullRequest.labels.nodes[]; (.name | type) == "string")))
    | .nodes as $entries
    | [$entries[] | select(.pullRequest.number == $number)]
    | select(length == 1)
    | .[0].position as $own
    | [$entries[] | select(.position <= $own)
        | {position, number: .pullRequest.number, title: .pullRequest.title, labels: [.pullRequest.labels.nodes[].name]}]
    | sort_by(.position, .number)
  ' <"$response_file" >"$queue_entries_json" 2>/dev/null; then
    while IFS= read -r -d '' entry_pos && IFS= read -r -d '' entry_number && IFS= read -r -d '' entry_title; do
      entry_problem="$(title_problem "$entry_title")"
      if [[ -n "$entry_problem" ]]; then
        title_result=fail
        echo "::error::check-contract: queued pull request #${entry_number} (position ${entry_pos}) title ${entry_problem}"
      fi
    done < <(jq -j '.[] | "\(.position)\u0000\(.number)\u0000\(.title)\u0000"' <"$queue_entries_json")

    while IFS=$'\t' read -r dnm_pos dnm_number; do
      [[ -n "$dnm_number" ]] || continue
      do_not_merge_result=fail
      echo "::error::check-contract: queued pull request #${dnm_number} (position ${dnm_pos}) carries the '$(escape_data "${DO_NOT_MERGE_LABEL:-}")' label and is in this merge group. ${dnm_fix}"
    done < <(jq -r --arg label "${DO_NOT_MERGE_LABEL:-}" '.[] | select(any(.labels[]; . == $label)) | "\(.position)\t\(.number)"' <"$queue_entries_json")

    if [[ "${ENFORCE_HOLD_LABEL:-false}" == true ]]; then
      hold_result=pass
      while IFS=$'\t' read -r held_pos held_number; do
        [[ -n "$held_number" ]] || continue
        hold_result=fail
        echo "::error::check-contract: queued pull request #${held_number} carries the '$(escape_data "${HOLD_LABEL:-}")' hold label and is in this merge group. ${hold_fix} (position ${held_pos})"
      done < <(jq -r --arg label "${HOLD_LABEL:-}" '.[] | select(any(.labels[]; . == $label)) | "\(.position)\t\(.number)"' <"$queue_entries_json")
    fi
  else
    title_result=fail
    do_not_merge_result=fail
    local -a blocking_labels=(-e "${DO_NOT_MERGE_LABEL:-}")
    [[ "${ENFORCE_HOLD_LABEL:-false}" != true ]] || blocking_labels+=(-e "${HOLD_LABEL:-}")
    if ! grep -qxF "${blocking_labels[@]}" "${scratch_dir}/labels.txt"; then
      emit_output unreadable true
    fi
    echo "::error::check-contract: merge-queue-unreadable: cannot verify titles or '$(escape_data "${DO_NOT_MERGE_LABEL:-}")' across the merge queue of '$(escape_data "$branch")' (pull request #${PR_NUMBER:-} absent from it, or its entries, titles, or labels incomplete); failing closed."
    hold_unreadable "the merge queue of '$(escape_data "$branch")' (pull request #${PR_NUMBER:-} absent from it, or its entries or their labels incomplete)"
  fi

  report_results "merge_group PR #${PR_NUMBER:-}" "${title_result:-skipped}" "${do_not_merge_result:-fail}" skipped "${hold_result:-skipped}"
  if [[ "${title_result:-}" == fail || "${do_not_merge_result:-}" == fail || "${hold_result:-}" == fail ]]; then
    echo "::error::check-contract: queued pull request #${PR_NUMBER:-} fails the contract; the merge queue removes it. Fix it and re-queue to merge."
    exit 1
  fi
  echo "check-contract: queued pull request #${PR_NUMBER:-} and all pull requests ahead of it in this merge group pass the '${DO_NOT_MERGE_LABEL:-}' check (title: ${title_result:-skipped})."
  if [[ "${hold_result:-}" == pass ]]; then
    echo "check-contract: no pull request in this merge group carries the '${HOLD_LABEL:-}' hold label."
  fi
  exit 0
}
