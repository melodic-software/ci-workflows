#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/run.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

repo="${tmp}/repo"
mkdir -p "${repo}/src" "${repo}/docs" "${repo}/config"
git -C "${repo}" init -q -b main
git -C "${repo}" config user.email test@example.com
git -C "${repo}" config user.name test

commit_file() {
  local rel="$1" content="$2" msg="$3" epoch="${4:-1700000000}"
  mkdir -p "$(dirname "${repo}/${rel}")"
  printf '%s\n' "${content}" >"${repo}/${rel}"
  git -C "${repo}" add "${rel}"
  GIT_AUTHOR_DATE="@${epoch} +0000" GIT_COMMITTER_DATE="@${epoch} +0000" \
    git -C "${repo}" commit -q -m "${msg}"
  git -C "${repo}" rev-parse HEAD
}

c1="$(commit_file src/app.cs 'v1' 'initial deployable' 1700000000)"
c1_cfg="$(commit_file config/manifest.json '{"version":1}' 'add manifest' 1700000100)"
c2="$(commit_file docs/notes.md 'doc' 'docs only change' 1700000200)"

fake_bin="${tmp}/bin"
mkdir -p "${fake_bin}"
cat >"${fake_bin}/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit
  shift 1
  local_args=("$@")
  endpoint=""
  jq_expr=""
  i=0
  while ((i < ${#local_args[@]})); do
    case "${local_args[i]}" in
      --jq) jq_expr="${local_args[i+1]}"; i=$((i + 2)) ;;
      --paginate) i=$((i + 1)) ;;
      --*) i=$((i + 1)) ;;
      *) endpoint="${local_args[i]}"; i=$((i + 1)) ;;
    esac
  done
  case "${endpoint}" in
    *actions/workflows/*/runs*) payload="${FAKE_RUNS_JSON}" ;;
    *actions/runs/*/jobs*)
      run_id="$(sed -E 's#.*actions/runs/([0-9]+)/jobs.*#\1#' <<<"${endpoint}")"
      if [[ "${FAIL_JOB_ID:-}" == "${run_id}" ]]; then
        echo "gh: HTTP 503 Service Unavailable" >&2
        exit 1
      fi
      file="${FAKE_JOBS_DIR}/${run_id}.json"
      payload="$(cat "${file}")"
      ;;
    *) echo "unexpected gh api call: ${endpoint}" >&2; exit 1 ;;
  esac
if [[ -n "${jq_expr}" ]]; then
  jq -r "${jq_expr}" <<<"${payload}"
else
  printf '%s\n' "${payload}"
fi
EOF
chmod +x "${fake_bin}/gh"

jobs_dir="${tmp}/jobs"
mkdir -p "${jobs_dir}"

assert_contains() {
  local haystack="$1" needle="$2" label="$3"
  if [[ "${haystack}" != *"${needle}"* ]]; then
    echo "FAIL (${label}): expected '${needle}' in:" >&2
    echo "${haystack}" >&2
    exit 1
  fi
}

run_case() {
  local out_file="$1" summary_file="$2"
  shift 2
  (
    cd "${repo}"
    env \
      "PATH=${fake_bin}:${PATH}" \
      "GITHUB_REPOSITORY=example/infra" \
      "GITHUB_OUTPUT=${out_file}" \
      "GITHUB_STEP_SUMMARY=${summary_file}" \
      "RUNNER_TEMP=${tmp}/runner-temp" \
      "FAKE_JOBS_DIR=${jobs_dir}" \
      "$@" bash "${script}"
  )
}

mkdir -p "${tmp}/runner-temp"

echo "case: up to date when only docs changed since deployed commit"
cat >"${jobs_dir}/102.json" <<'EOF'
{"jobs":[{"steps":[{"name":"Preview only","conclusion":"success"}]}]}
EOF
cat >"${jobs_dir}/101.json" <<'EOF'
{"jobs":[{"steps":[{"name":"Publish stack","conclusion":"success"}]}]}
EOF
runs_json=$(jq -nc --arg c2 "${c2}" --arg c1 "${c1_cfg}" '
  {"workflow_runs":[
    {"id":102,"head_sha":$c2,"run_started_at":"2026-01-02T00:00:00Z"},
    {"id":101,"head_sha":$c1,"run_started_at":"2026-01-01T00:00:00Z"}
  ]}
')
out1="${tmp}/out1"
sum1="${tmp}/sum1"
run_case "${out1}" "${sum1}" \
  "FAKE_RUNS_JSON=${runs_json}" \
  "DEPLOY_STEP_NAME=Publish stack" \
  "DEPLOYABLE_PATHS=src"$'\n'"config" >/dev/null
out1_txt="$(cat "${out1}")"
assert_contains "${out1_txt}" "live-commit=${c1_cfg}" "case1 live"
assert_contains "${out1_txt}" "failed=false" "case1 failed"
assert_contains "${out1_txt}" "pending-count=0" "case1 pending"

echo "case: undeployed commit detected with overdue, archive-path, summary, and notice"
c3="$(commit_file src/app.cs 'v2' 'deployable update' 1700010000)"
out2="${tmp}/out2"
sum2="${tmp}/sum2"
stdout2="$(run_case "${out2}" "${sum2}" \
  "FAKE_RUNS_JSON=${runs_json}" \
  "DEPLOY_STEP_NAME=Publish stack" \
  "DEPLOYABLE_PATHS=src"$'\n'"config" \
  "ARCHIVE_PATH=config" \
  "REMEDY=Dispatch release-deploy.yml." \
  "NOW_EPOCH=$((1700010000 + 80 * 3600))" \
  'OPTIONS_JSON={"overdueHours":72,"writeSummary":true,"emitNotice":true}')"
out2_txt="$(cat "${out2}")"
assert_contains "${out2_txt}" "failed=true" "case2 failed"
assert_contains "${out2_txt}" "overdue=true" "case2 overdue"
assert_contains "${out2_txt}" "pending-count=1" "case2 pending"
assert_contains "${out2_txt}" "deployable update" "case2 commit subject"
assert_contains "${out2_txt}" "Dispatch release-deploy.yml." "case2 remedy"
assert_contains "${stdout2}" "::notice title=Not deployed yet::" "case2 notice"
assert_contains "$(cat "${sum2}")" "## Last applied commit" "case2 summary"
archive_dir="$(sed -n 's/^archive-dir=//p' "${out2}")"
[[ -f "${archive_dir}/manifest.json" ]] || {
  echo "FAIL (case2): missing archived manifest" >&2
  exit 1
}
assert_contains "$(cat "${archive_dir}/manifest.json")" '"version":1' "case2 archived content"

echo "case: unknown deploy commit with failOnUnknown=false reports failed=true"
out3="${tmp}/out3"
sum3="${tmp}/sum3"
run_case "${out3}" "${sum3}" \
  'FAKE_RUNS_JSON={"workflow_runs":[]}' \
  "DEPLOY_STEP_NAME=Publish stack" \
  "DEPLOYABLE_PATHS=src" \
  'OPTIONS_JSON={"failOnUnknown":false}' >/dev/null
out3_txt="$(cat "${out3}")"
assert_contains "${out3_txt}" "failed=true" "case3 failed"
assert_contains "${out3_txt}" "live-commit=" "case3 empty live"

echo "case: unknown deploy commit with failOnUnknown=true exits non-zero"
out4="${tmp}/out4"
sum4="${tmp}/sum4"
rc4=0
(
  cd "${repo}"
  env \
    "PATH=${fake_bin}:${PATH}" \
    "GITHUB_REPOSITORY=example/infra" \
    "GITHUB_OUTPUT=${out4}" \
    "GITHUB_STEP_SUMMARY=${sum4}" \
    "RUNNER_TEMP=${tmp}/runner-temp" \
    "FAKE_JOBS_DIR=${jobs_dir}" \
    'FAKE_RUNS_JSON={"workflow_runs":[]}' \
    "DEPLOY_STEP_NAME=Publish stack" \
    "DEPLOYABLE_PATHS=src" \
    'OPTIONS_JSON={"failOnUnknown":true}' \
    bash "${script}" >/dev/null 2>&1
) || rc4=$?
[[ "${rc4}" -ne 0 ]] || {
  echo "FAIL (case4): expected non-zero exit when failOnUnknown=true" >&2
  exit 1
}

echo "case: skips non-ancestor SHA even when step succeeded"
orphan_sha="1111111111111111111111111111111111111111"
cat >"${jobs_dir}/103.json" <<'EOF'
{"jobs":[{"steps":[{"name":"Publish stack","conclusion":"success"}]}]}
EOF
runs_orphan=$(jq -nc --arg orphan "${orphan_sha}" --arg c3 "${c3}" '
  {"workflow_runs":[
    {"id":103,"head_sha":$orphan,"run_started_at":"2026-01-03T00:00:00Z"},
    {"id":101,"head_sha":$c3,"run_started_at":"2026-01-02T00:00:00Z"}
  ]}
')
out5="${tmp}/out5"
sum5="${tmp}/sum5"
run_case "${out5}" "${sum5}" \
  "FAKE_RUNS_JSON=${runs_orphan}" \
  "DEPLOY_STEP_NAME=Publish stack" \
  "DEPLOYABLE_PATHS=src" >/dev/null
assert_contains "$(cat "${out5}")" "live-commit=${c3}" "case5 skips non-ancestor"
assert_contains "$(cat "${out5}")" "failed=false" "case5 up-to-date"

echo "case: rejects unknown options-json keys"
out6="${tmp}/out6"
sum6="${tmp}/sum6"
rc6=0
(
  cd "${repo}"
  env \
    "PATH=${fake_bin}:${PATH}" \
    "GITHUB_REPOSITORY=example/infra" \
    "GITHUB_OUTPUT=${out6}" \
    "GITHUB_STEP_SUMMARY=${sum6}" \
    "RUNNER_TEMP=${tmp}/runner-temp" \
    "FAKE_JOBS_DIR=${jobs_dir}" \
    "FAKE_RUNS_JSON=${runs_json}" \
    "DEPLOY_STEP_NAME=Publish stack" \
    "DEPLOYABLE_PATHS=src" \
    'OPTIONS_JSON={"bogusKey":1}' \
    bash "${script}" >/dev/null 2>&1
) || rc6=$?
[[ "${rc6}" -ne 0 ]] || {
  echo "FAIL (case6): expected unknown options-json key to fail" >&2
  exit 1
}

echo "case: fails closed when jobs API returns an error instead of falling back"
out7="${tmp}/out7"
sum7="${tmp}/sum7"
rc7=0
(
  cd "${repo}"
  env \
    "PATH=${fake_bin}:${PATH}" \
    "GITHUB_REPOSITORY=example/infra" \
    "GITHUB_OUTPUT=${out7}" \
    "GITHUB_STEP_SUMMARY=${sum7}" \
    "RUNNER_TEMP=${tmp}/runner-temp" \
    "FAKE_JOBS_DIR=${jobs_dir}" \
    "FAIL_JOB_ID=102" \
    "FAKE_RUNS_JSON=${runs_json}" \
    "DEPLOY_STEP_NAME=Publish stack" \
    "DEPLOYABLE_PATHS=src" \
    bash "${script}" >/dev/null 2>&1
) || rc7=$?
[[ "${rc7}" -ne 0 ]] || {
  echo "FAIL (case7): expected jobs API error to fail closed" >&2
  exit 1
}

echo "case: commit subject with workflow command markers is wrapped in stop-commands"
c4="$(commit_file src/app.cs 'v3' 'fix ##[error]spoofed command' 1700020000)"
out8="${tmp}/out8"
sum8="${tmp}/sum8"
stdout8="$(run_case "${out8}" "${sum8}" \
  "FAKE_RUNS_JSON=${runs_json}" \
  "DEPLOY_STEP_NAME=Publish stack" \
  "DEPLOYABLE_PATHS=src")"
assert_contains "${stdout8}" "::stop-commands::" "case8 stop-commands"
[[ -n "${c4}" ]]

[[ -n "${c1}" ]]

echo "check-pulumi-deployed-commit: all tests passed"
