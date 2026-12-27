#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/workflow-command.sh
# shellcheck disable=SC1091 # false-positive: sibling shared helper resolved via BASH_SOURCE at runtime
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
: "${DEPLOY_STEP_NAME:?DEPLOY_STEP_NAME is required}"
: "${DEPLOYABLE_PATHS:?DEPLOYABLE_PATHS is required}"

workflow="${WORKFLOW:-release-deploy.yml}"
remedy="${REMEDY:-}"
archive_path="${ARCHIVE_PATH:-}"
default_options='{}'
options_json="${OPTIONS_JSON:-${default_options}}"

if ! jq -e 'type == "object"' <<<"${options_json}" >/dev/null 2>&1; then
  echo "::error::check-pulumi-deployed-commit: options-json must be a JSON object"
  exit 2
fi

unknown_keys="$(jq -r '
  keys - ["runStatus","perPage","branch","event","overdueHours","failOnUnknown","writeSummary","summaryHeading","emitNotice"]
  | join(", ")
' <<<"${options_json}")"
if [[ -n "${unknown_keys}" ]]; then
  echo "::error::check-pulumi-deployed-commit: unknown options-json key(s): ${unknown_keys}"
  exit 2
fi

opt_val() {
  local key="$1" default_val="$2"
  jq -r --arg k "${key}" --arg d "${default_val}" 'if (.[$k] == null) then $d else (.[$k] | tostring) end' <<<"${options_json}"
}

run_status="$(opt_val runStatus success)"
per_page="$(opt_val perPage 50)"
branch="$(opt_val branch main)"
event="$(opt_val event workflow_dispatch)"
overdue_hours="$(opt_val overdueHours 0)"
fail_on_unknown="$(opt_val failOnUnknown false)"
write_summary="$(opt_val writeSummary false)"
summary_heading="$(opt_val summaryHeading "Last applied commit")"
emit_notice="$(opt_val emitNotice false)"

case "${run_status}" in
  success | completed) ;;
  *)
    echo "::error::check-pulumi-deployed-commit: runStatus must be 'success' or 'completed' (got '${run_status}')"
    exit 2
    ;;
esac

if ! [[ "${per_page}" =~ ^[0-9]+$ ]] || ((per_page < 1 || per_page > 100)); then
  echo "::error::check-pulumi-deployed-commit: perPage must be an integer between 1 and 100 (got '${per_page}')"
  exit 2
fi

if ! [[ "${overdue_hours}" =~ ^[0-9]+$ ]]; then
  echo "::error::check-pulumi-deployed-commit: overdueHours must be a non-negative integer (got '${overdue_hours}')"
  exit 2
fi

for flag_name in fail_on_unknown write_summary emit_notice; do
  flag_val="${!flag_name}"
  if [[ "${flag_val}" != true && "${flag_val}" != false ]]; then
    echo "::error::check-pulumi-deployed-commit: ${flag_name} must be boolean true or false (got '${flag_val}')"
    exit 2
  fi
done

deployable=()
while IFS= read -r line; do
  line="${line%$'\r'}"
  [[ -n "${line}" ]] || continue
  deployable+=("${line}")
done <<<"${DEPLOYABLE_PATHS}"

if [[ "${#deployable[@]}" -eq 0 ]]; then
  echo "::error::check-pulumi-deployed-commit: deployable-paths must include at least one pathspec"
  exit 2
fi

write_outputs() {
  local live_sha="$1" head_sha="$2" failed_val="$3" overdue_val="$4" pending_val="$5" archive_val="$6" body_text="$7"
  local delim body_file
  delim="DEPLOYED_COMMIT_BODY_$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
  if [[ "${write_summary}" == true && -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '## %s\n\n%s\n\n' "${summary_heading}" "${body_text}" >>"${GITHUB_STEP_SUMMARY}"
  fi
  body_file="$(mktemp)"
  printf '%s\n' "${body_text}" >"${body_file}"
  print_without_commands "${body_file}"
  rm -f "${body_file}"
  {
    printf 'live-commit=%s\n' "${live_sha}"
    printf 'head-commit=%s\n' "${head_sha}"
    printf 'failed=%s\n' "${failed_val}"
    printf 'overdue=%s\n' "${overdue_val}"
    printf 'pending-count=%s\n' "${pending_val}"
    printf 'archive-dir=%s\n' "${archive_val}"
    printf 'body<<%s\n%s\n%s\n' "${delim}" "${body_text}" "${delim}"
  } >>"${GITHUB_OUTPUT}"
}

append_remedy() {
  local text="$1"
  if [[ -n "${remedy}" ]]; then
    printf '%s %s' "${text}" "${remedy}"
  else
    printf '%s' "${text}"
  fi
}

if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  echo "::error::check-pulumi-deployed-commit requires full git history; check out the repository with fetch-depth: 0."
  exit 1
fi

head_sha="$(git rev-parse HEAD)"
runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/${workflow}/runs?branch=${branch}&event=${event}&status=${run_status}&per_page=${per_page}" \
  --jq '.workflow_runs | sort_by(.run_started_at) | reverse[] | "\(.id) \(.head_sha)"')"

live=""
while read -r id sha; do
  [[ -n "${id}" ]] || continue
  git merge-base --is-ancestor "${sha}" HEAD || continue
  step_names="$(gh api --paginate "repos/${GITHUB_REPOSITORY}/actions/runs/${id}/jobs?per_page=100" \
    --jq '.jobs[].steps[]? | select(.conclusion == "success") | .name')"
  if grep -Fxq -- "${DEPLOY_STEP_NAME}" <<<"${step_names}"; then
    live="${sha}"
    break
  fi
done <<<"${runs}"

if [[ -z "${live}" ]]; then
  unknown_msg="None of the last ${per_page} ${run_status} \`${workflow}\` runs completed \`${DEPLOY_STEP_NAME}\` from a commit of ${branch}, so the live commit is unknown."
  unknown_msg="$(append_remedy "${unknown_msg}")"
  if [[ "${fail_on_unknown}" == true ]]; then
    printf '::error::%s\n' "$(escape_data "${unknown_msg}")"
    exit 1
  fi
  write_outputs "" "${head_sha}" "true" "false" "0" "" "${unknown_msg}"
  exit 0
fi

archive_dir=""
if [[ -n "${archive_path}" ]]; then
  : "${RUNNER_TEMP:?RUNNER_TEMP is required when archive-path is set}"
  deployed="$(mktemp -d "${RUNNER_TEMP}/deployed-XXXXXX")"
  git archive "${live}" -- "${archive_path}" | tar -x -C "${deployed}"
  archive_dir="${deployed}/${archive_path}"
fi

differs=0
git diff --quiet "${live}" "${head_sha}" -- "${deployable[@]}" || differs=$?
case "${differs}" in
  0)
    up_to_date="The live commit ${live} has all the deployable code of ${branch} (${head_sha})."
    write_outputs "${live}" "${head_sha}" "false" "false" "0" "${archive_dir}" "${up_to_date}"
    exit 0
    ;;
  1) ;;
  *)
    echo "::error::git could not compare the live commit ${live} with ${head_sha}"
    exit 1
    ;;
esac

pending_count="$(git rev-list --count --first-parent "${live}..${head_sha}" -- "${deployable[@]}")"
overdue="false"
waited=""
if ((overdue_hours > 0)); then
  oldest="$(git log --first-parent --format='%ct' "${live}..${head_sha}" -- "${deployable[@]}" | sort -n | sed -n 1p)"
  if [[ -n "${oldest}" ]]; then
    now_epoch="${NOW_EPOCH:-$(date +%s)}"
    waited=$(((now_epoch - oldest) / 3600))
    if ((waited >= overdue_hours)); then
      overdue="true"
    fi
  fi
  commits="$(git log --first-parent -n 50 --format='%h %cI %s' "${live}..${head_sha}" -- "${deployable[@]}")"
  if [[ -n "${waited}" ]]; then
    header="Not deployed yet: the last deploy was ${live} (${branch} is at ${head_sha}), and these merged commits wait for a deploy, the oldest for ${waited} hours:"
  else
    header="Not deployed yet: the last deploy was ${live} (${branch} is at ${head_sha}), and merged commits wait for a deploy:"
  fi
else
  commits="$(git log --first-parent -n 50 --format='%h %s' "${live}..${head_sha}" -- "${deployable[@]}")"
  header="The last successful deploy published ${live}. \`${branch}\` is at ${head_sha}, and these merged commits change deployable code that is not live:"
fi

body="${header}

~~~text
${commits}
~~~"
if [[ -n "${remedy}" ]]; then
  body="${body}

${remedy}"
fi

if [[ "${emit_notice}" == true ]]; then
  if [[ -n "${waited}" ]]; then
    echo "::notice title=Not deployed yet::Merged changes wait for a deploy, the oldest for ${waited} hours. The last deploy was ${live}."
  else
    echo "::notice title=Not deployed yet::${pending_count} merged commit(s) wait for a deploy. The last deploy was ${live}."
  fi
fi

write_outputs "${live}" "${head_sha}" "true" "${overdue}" "${pending_count}" "${archive_dir}" "${body}"
