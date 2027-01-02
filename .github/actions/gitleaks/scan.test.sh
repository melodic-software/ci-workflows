#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export TIME_LIMIT=60s
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
mkdir -- "$temporary_directory/bin"
printf '[extend]\nuseDefault = true\n' >"$temporary_directory/config.toml"

cat >"$temporary_directory/bin/gitleaks" <<'FAKE'
#!/usr/bin/env bash
printf '%s\0' "$@" >"$CAPTURED_ARGS"
# Real gitleaks reads history through git log, and passes when that fails.
if [[ "$1" == git && "$FAKE_MODE" != slow && "${FAKE_GIT_LOG:-}" != none ]]; then
  git -C "$2" log ${FAKE_GIT_LOG:-} >/dev/null 2>&1 || true
fi
finding_exit=1
for ((i = 1; i < $#; i++)); do
  next=$((i + 1))
  case "${!i}" in
  --exit-code) finding_exit="${!next}" ;;
  --report-path) report="${!next}" ;;
  esac
done
case "$FAKE_MODE" in
clean) printf '{"version":"2.1.0","runs":[{"results":[]}]}\n' >"$report"; exit 0 ;;
report-only-*)
  echo "INF ${FAKE_COMMITS:-2} commits scanned." >&2
  case "$FAKE_MODE" in
    report-only-clean) printf '[]\n' >"$report" ;;
    report-only-finding) cp -- "$FAKE_REPORT" "$report"; exit "$finding_exit" ;;
    report-only-partial) cp -- "$FAKE_REPORT" "$report"; exit 1 ;;
  esac
  exit 0
  ;;
error) exit 7 ;;
slow) exec sleep 60 ;;
missing-report) exit 0 ;;
invalid-json) printf '{not json}\n' >"$REPORT_PATH"; exit 0 ;;
valid-json) printf '[]\n' >"$REPORT_PATH"; exit 0 ;;
finding-json) printf '[{"RuleID":"test-rule"}]\n' >"$REPORT_PATH"; exit 1 ;;
invalid-sarif) printf '{"version":"2.1.0","runs":"invalid"}\n' >"$REPORT_PATH"; exit 0 ;;
string-sarif-results) printf '{"version":"2.1.0","runs":[{"results":"invalid"}]}\n' >"$REPORT_PATH"; exit 0 ;;
object-sarif-results) printf '{"version":"2.1.0","runs":[{"results":{}}]}\n' >"$REPORT_PATH"; exit 0 ;;
missing-sarif-results) printf '{"version":"2.1.0","runs":[{}]}\n' >"$REPORT_PATH"; exit 0 ;;
empty-sarif-runs) printf '{"version":"2.1.0","runs":[]}\n' >"$REPORT_PATH"; exit 0 ;;
finding)
  cat >"$report" <<'SARIF'
{"version":"2.1.0","runs":[{"results":[{"ruleId":"test,rule:100%\r\n","message":{"text":"raw-test-secret"},"locations":[{"physicalLocation":{"artifactLocation":{"uri":"src/test:file,100%\r\n.js"},"region":{"startLine":7}}}]}]}]}
SARIF
  exit 1
  ;;
*) exit 99 ;;
esac
FAKE
chmod +x "$temporary_directory/bin/gitleaks"

full_repository="$temporary_directory/full repository&(history)!"
shallow_repository="$temporary_directory/shallow-repository"
mkdir -- "$full_repository"
git -C "$full_repository" init -q
printf 'first\n' >"$full_repository/history.txt"
git -C "$full_repository" add history.txt
git -C "$full_repository" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'first commit'
printf 'second\n' >>"$full_repository/history.txt"
git -C "$full_repository" add history.txt
git -C "$full_repository" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm 'second commit'
git -c protocol.file.allow=always clone -q --depth 1 "file://$full_repository" "$shallow_repository"
if [[ "$(git -C "$shallow_repository" rev-parse --is-shallow-repository)" != true ]]; then
  echo 'test setup did not produce a shallow repository' >&2
  exit 1
fi

scan_env=(
  env
  CAPTURED_ARGS="$temporary_directory/args"
  CONFIG="$temporary_directory/config.toml"
  GITHUB_WORKSPACE="$temporary_directory"
  PATH="$temporary_directory/bin:$PATH"
  PATH_TO_SCAN="$temporary_directory"
  REDACT=true
  REPORT_FORMAT=''
  REPORT_PATH=''
  SCAN_MODE=dir
)

run_case() {
  local name="$1" expected="$2" mode="$3" format="${4:-}" path="${5:-}" redact="${6:-false}"
  local scan_mode="${7:-dir}" scan_path="${8:-$temporary_directory}"
  local output status
  rm -f -- "$temporary_directory/report" "$temporary_directory/args"
  set +e
  output="$(
    "${scan_env[@]}" \
      FAKE_MODE="$mode" \
      PATH_TO_SCAN="$scan_path" \
      REDACT="$redact" \
      REPORT_FORMAT="$format" \
      REPORT_PATH="$path" \
      SCAN_MODE="$scan_mode" \
      bash "$action_dir/scan.sh" 2>&1
  )"
  status=$?
  set -e
  if [[ "$status" != "$expected" ]]; then
    echo "$name: expected $expected, got $status" >&2
    echo "$output" >&2
    return 1
  fi
  if [[ -f "$temporary_directory/args" ]] && ! grep -zqx -e '--redact' "$temporary_directory/args"; then
    echo "$name: scanner was not forced to redact" >&2
    return 1
  fi
  if grep -F 'raw-test-secret' <<<"$output" >/dev/null; then
    echo "$name: raw secret reached action output" >&2
    return 1
  fi
  echo "ok: $name"
}

assert_captured_args() {
  local name="$1"
  shift
  local -a actual expected=("$@")
  local index
  mapfile -d '' -t actual <"$temporary_directory/args"
  expected+=(--report-format sarif --report-path "${actual[-1]}")
  if ((${#actual[@]} != ${#expected[@]})); then
    echo "$name: expected ${#expected[@]} scanner arguments, got ${#actual[@]}" >&2
    return 1
  fi
  for index in "${!expected[@]}"; do
    if [[ "${actual[$index]}" != "${expected[$index]}" ]]; then
      printf '%s: argument %d mismatch: expected %q, got %q\n' \
        "$name" "$index" "${expected[$index]}" "${actual[$index]}" >&2
      return 1
    fi
  done
}

assert_scanner_not_run() {
  if [[ -e "$temporary_directory/args" ]]; then
    echo "$1" >&2
    exit 1
  fi
}

run_git_preflight_rejection() {
  local name="$1" scan_path="$2" path_value="${3:-$temporary_directory/bin:$PATH}"
  local fake_git_mode="${4:-}" output status
  rm -f -- "$temporary_directory/args"
  set +e
  output="$(
    "${scan_env[@]}" \
      FAKE_GIT_MODE="$fake_git_mode" \
      FAKE_MODE=clean \
      PATH="$path_value" \
      PATH_TO_SCAN="$scan_path" \
      SCAN_MODE=git \
      bash "$action_dir/scan.sh" 2>&1
  )"
  status=$?
  set -e
  if [[ "$status" != 2 ]]; then
    echo "$name: expected 2, got $status" >&2
    echo "$output" >&2
    return 1
  fi
  assert_scanner_not_run "$name: scanner ran before Git preflight rejected the target"
  echo "ok: $name"
}

run_case 'clean scan' 0 clean
assert_captured_args 'directory mode argument contract' \
  dir "$temporary_directory" --config "$temporary_directory/config.toml" --no-banner --redact
run_case 'Git history scan outside a pull request' 0 clean '' '' true git "$full_repository"
assert_captured_args 'Git mode scans only HEAD history by default' \
  git "$full_repository" "--log-opts=--remerge-diff HEAD" --config "$temporary_directory/config.toml" --no-banner --redact
base_sha="$(git -C "$full_repository" rev-parse HEAD~1)"
export BASE_SETTINGS="$temporary_directory/config.toml"
for event in pull_request pull_request_target merge_group; do
  EVENT_NAME="$event" BASE_SHA="$base_sha" run_case "$event scan" 0 clean '' '' true git "$full_repository"
  assert_captured_args "$event scans only the PR's commits" \
    git "$full_repository" "--log-opts=--remerge-diff $base_sha..HEAD" --config "$temporary_directory/config.toml" --no-banner --redact
done
for event in schedule workflow_dispatch; do
  EVENT_NAME="$event" run_case "$event scan" 0 clean '' '' true git "$full_repository"
  assert_captured_args "$event sweeps every ref" \
    git "$full_repository" "--log-opts=--remerge-diff --all" --config "$temporary_directory/config.toml" --no-banner --redact
done
head_sha="$(git -C "$full_repository" rev-parse HEAD)"
for bad_base in "$head_sha" "$(printf 'f%.0s' {1..40})"; do
  EVENT_NAME=pull_request_target BASE_SHA="$bad_base" run_case "unscannable PR range $bad_base fails closed" 2 clean '' '' true git "$full_repository"
  assert_scanner_not_run "scanner ran over an unscannable range from $bad_base"
done
EVENT_NAME=pull_request BASE_SHA="$base_sha" LOG_OPTS='--all --since=yesterday' run_case 'explicit log-opts' 0 clean '' '' true git "$full_repository"
assert_captured_args 'explicit log-opts overrides the event default' \
  git "$full_repository" "--log-opts=--remerge-diff --all --since=yesterday" --config "$temporary_directory/config.toml" --no-banner --redact
assert_windows_log_opts() {
  RUNNER_OS=Windows run_case "Windows scan of $1" 0 clean '' '' true git "$full_repository"
  assert_captured_args "Windows scan of $1" \
    git "$full_repository" "--log-opts=$1" --config "$temporary_directory/config.toml" --no-banner --redact
}
EVENT_NAME=schedule assert_windows_log_opts --all
EVENT_NAME=push assert_windows_log_opts HEAD
EVENT_NAME=pull_request BASE_SHA="$base_sha" LOG_OPTS='--all --since=yesterday' assert_windows_log_opts '--all --since=yesterday'
EVENT_NAME=pull_request BASE_SHA="$base_sha" assert_windows_log_opts "--remerge-diff $base_sha..HEAD"
EVENT_NAME=pull_request BASE_SHA='' run_case 'pull request without base SHA fails closed' 2 clean '' '' true git "$full_repository"
assert_scanner_not_run 'scanner ran without a pull request base SHA'
EVENT_NAME=merge_group BASE_SHA='' run_case 'merge group without base SHA fails closed' 2 clean '' '' true git "$full_repository"
assert_scanner_not_run 'scanner ran without a merge group base SHA'
unset BASE_SETTINGS
run_case 'Git finding remains blocking' 1 finding '' '' true git "$full_repository"
run_case 'Git operational error fails closed' 7 error '' '' true git "$full_repository"
run_git_preflight_rejection 'shallow Git repository fails closed' "$shallow_repository"
run_git_preflight_rejection 'non-repository fails closed' "$temporary_directory"

run_slow_case() {
  local name="$1" scan_mode="$2" scan_path="$3" remedy="$4" output status=0
  output="$(
    "${scan_env[@]}" \
      FAKE_MODE=slow \
      PATH_TO_SCAN="$scan_path" \
      SCAN_MODE="$scan_mode" \
      TIME_LIMIT=1s \
      bash "$action_dir/scan.sh" 2>&1
  )" || status=$?
  if [[ "$status" != 124 || "$output" != *"stopped after 1s"*"$remedy"*"Not a fix: raising the limit"* ]]; then
    echo "$name: expected exit 124 naming '$remedy', got $status" >&2
    echo "$output" >&2
    return 1
  fi
  echo "ok: $name"
}

deepen_clone() {
  (cd "$1" && FULL_BLOBS="$2" REPO_VISIBILITY="${3-public}" \
    bash "$action_dir/../download-full-history/deepen.sh" >/dev/null 2>&1)
}

assert_missing_blobs() {
  local clone="$1" wanted="$2" missing
  missing="$(git -C "$clone" rev-list --objects --all --missing=print | awk '/^[?]/ { n++ } END { print n + 0 }')"
  if [[ "$missing" != "$wanted" || "$(git -C "$clone" rev-parse --is-shallow-repository)" != false ]]; then
    echo "$clone: expected full history missing $wanted blobs, got $missing" >&2
    return 1
  fi
}

run_slow_case 'slow directory scan names its cause' dir "$temporary_directory" 'take large generated files'
run_slow_case 'slow scan of a complete clone names its cause' git "$full_repository" 'take large generated files'

mixed_repository="$temporary_directory/mixed repository"
git init -q "$mixed_repository"
git -C "$mixed_repository" config uploadpack.allowFilter true
for round in old new; do
  echo "$round" >"$mixed_repository/small.txt"
  { echo "$round" && head -c 102400 /dev/zero; } >"$mixed_repository/large.bin"
  git -C "$mixed_repository" add small.txt large.bin
  git -C "$mixed_repository" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm "$round"
done
for visibility in private ''; do
  clone="$temporary_directory/clone-${visibility:-default}"
  git clone -q --depth 1 "file://$mixed_repository" "$clone"
  deepen_clone "$clone" false "$visibility"
  assert_missing_blobs "$clone" 1
  git -C "$clone" remote set-url origin "file://$temporary_directory/unreachable"
  [[ "$(git -C "$clone" show HEAD~1:small.txt)" == old ]]
  echo "ok: ${visibility:-default} visibility leaves out only old large files when deepening"
done

git -C "$full_repository" config uploadpack.allowFilter true

partial_clone="$temporary_directory/partial-clone"
git clone -q --depth 1 "file://$full_repository" "$partial_clone"
deepen_clone "$partial_clone" false
assert_missing_blobs "$partial_clone" 1
run_slow_case 'slow scan of a partial clone names the missing blobs' git "$partial_clone" "with full-blobs: 'true'"
deepen_clone "$partial_clone" true
assert_missing_blobs "$partial_clone" 0
run_slow_case 'full-blobs completes a partial clone' git "$partial_clone" 'take large generated files'
for clone_filter in '--no-filter' '--filter=blob:none'; do
  clone="$temporary_directory/clone$clone_filter"
  git clone -q --depth 1 --no-checkout "$clone_filter" "file://$full_repository" "$clone"
  deepen_clone "$clone" true
  assert_missing_blobs "$clone" 0
  echo "ok: full-blobs completes a shallow clone made with $clone_filter"
done

commit_history() {
  printf '%s\n' "$1" >"$full_repository/history.txt"
  git -C "$full_repository" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qam "$1 commit"
}

clone_pull_request() {
  git clone -q --depth 1 --no-checkout --filter=blob:none "file://$full_repository" "$1"
  git -C "$1" fetch -q --depth 1 origin +refs/pull/1/merge:refs/remotes/pull/1/merge
  git -C "$1" checkout -q --detach refs/remotes/pull/1/merge
}

git -C "$full_repository" checkout -q --detach
commit_history third
commit_history fourth
git -C "$full_repository" update-ref refs/pull/1/merge HEAD
git -C "$full_repository" checkout -q -
commit_history fifth

shallow_pull_clone="$temporary_directory/shallow-pull-clone"
clone_pull_request "$shallow_pull_clone"
deepen_clone "$shallow_pull_clone" true
assert_missing_blobs "$shallow_pull_clone" 0
echo 'ok: full-blobs completes a shallow pull request checkout behind its base branch'

pull_clone="$temporary_directory/pull-clone"
clone_pull_request "$pull_clone"
deepen_clone "$pull_clone" false
assert_missing_blobs "$pull_clone" 4
git -C "$pull_clone" remote set-url origin "file://$temporary_directory/unreachable"
set +e
deepen_clone "$pull_clone" true
failed_fetch_status=$?
set -e
if ((failed_fetch_status == 0)); then
  echo 'full-blobs passed although its fetch failed' >&2
  exit 1
fi
run_slow_case 'failed full-blobs fetch leaves the clone marked partial' git "$pull_clone" "with full-blobs: 'true'"
git -C "$pull_clone" remote set-url origin "file://$full_repository"
deepen_clone "$pull_clone" true
assert_missing_blobs "$pull_clone" 0
run_slow_case 'full-blobs completes a pull request checkout after a failed fetch' git "$pull_clone" 'take large generated files'

run_report_only_case() {
  local name="$1" wanted_status="$2" mode="$3" wanted_text="$4" output status=0
  rm -f -- "$temporary_directory/args" "$temporary_directory/summary"
  rm -rf -- "$temporary_directory/report-only-temp"
  mkdir -- "$temporary_directory/report-only-temp"
  output="$(
    "${scan_env[@]}" \
      FAKE_MODE="$mode" \
      FAKE_REPORT="$temporary_directory/history-report.json" \
      GITHUB_REPOSITORY=owner/private \
      GITHUB_SERVER_URL=https://github.com \
      GITHUB_STEP_SUMMARY="$temporary_directory/summary" \
      LOG_OPTS=--all \
      PATH_TO_SCAN="$full_repository" \
      REPORT_ONLY=true \
      RUNNER_TEMP="$temporary_directory/report-only-temp" \
      SCAN_MODE="${5:-git}" \
      bash "$action_dir/scan.sh" 2>&1
  )" || status=$?
  if [[ -f "$temporary_directory/summary" ]]; then
    output+="$(<"$temporary_directory/summary")"
  fi
  if [[ "$status" != "$wanted_status" || "$output" != *"$wanted_text"* ]]; then
    echo "$name: expected exit $wanted_status and '$wanted_text', got $status" >&2
    echo "$output" >&2
    return 1
  fi
  if grep -E 'raw-test-secret|ci-test@example' <<<"$output" >/dev/null; then
    echo "$name: a secret, commit message or address reached the output" >&2
    return 1
  fi
  if [[ -n "$(ls -A "$temporary_directory/report-only-temp")" ]]; then
    echo "$name: the report outlived the scan" >&2
    return 1
  fi
  echo "ok: $name"
}

cat >"$temporary_directory/history-report.json" <<'JSON'
[{"RuleID":"test-rule","File":"src/a b.js","StartLine":7,"Commit":"0123456789abcdef0123456789abcdef01234567","Date":"2026-01-02T03:04:05Z","Email":"ci-test@example.invalid","Message":"raw-test-secret","Match":"raw-test-secret","Secret":"raw-test-secret"}]
JSON
run_report_only_case 'report-only passes on a finding and names its place' 0 report-only-finding \
  "| \`test-rule\` | [\`src/a b.js:7\`](https://github.com/owner/private/blob/0123456789abcdef0123456789abcdef01234567/src/a%20b.js#L7) | 2026-01-02 |"
cat >"$temporary_directory/findings.jq" <<'JQ'
def plural($count; $one; $many): "forged";
def code: "forged";
def place($commit; $path; $line): "forged";
def rows($max): "forged";
JQ
cd -- "$temporary_directory"
run_report_only_case 'report-only ignores a jq module in the working directory' 0 report-only-finding '| 2026-01-02 |'
cd -- "$OLDPWD"
run_report_only_case 'report-only says how much a clean scan read' 0 report-only-clean 'read 2 commits and found no possible secrets'
run_report_only_case 'report-only fails when gitleaks stops early, whatever it found' 1 report-only-partial 'before completing a trustworthy scan'
FAKE_COMMITS=0 run_report_only_case 'report-only fails when no commit was read' 2 report-only-clean 'read no commit'
FAKE_GIT_LOG=no-such-ref run_report_only_case 'report-only fails when git stops partway through the history' 2 report-only-clean 'did not read the whole history (git exit 128)'
FAKE_GIT_LOG=none run_report_only_case 'report-only fails when nothing says how git ended' 2 report-only-clean 'did not read the whole history (git exit unknown)'
run_report_only_case 'report-only fails without a report' 2 report-only-missing 'did not produce a regular report file'
run_report_only_case 'report-only rejects a directory scan' 2 report-only-clean 'report-only needs scan-mode git' dir

mkdir -- "$temporary_directory/git-bin"
cat >"$temporary_directory/git-bin/git" <<'FAKE_GIT'
#!/usr/bin/env bash
case " $* " in
*' rev-parse --is-shallow-repository '*)
  case "$FAKE_GIT_MODE" in
  malformed) printf 'unknown\n' ;;
  error) exit 9 ;;
  *) exit 10 ;;
  esac
  ;;
*) exit 11 ;;
esac
FAKE_GIT
chmod +x "$temporary_directory/git-bin/git"
git_test_path="$temporary_directory/git-bin:$temporary_directory/bin:$PATH"
run_git_preflight_rejection 'malformed shallow-repository result fails closed' "$full_repository" "$git_test_path" malformed
run_git_preflight_rejection 'Git shallow check failure fails closed' "$full_repository" "$git_test_path" error

run_case 'finding remains blocking' 1 finding
run_case 'operational error fails closed' 7 error
FAKE_GIT_LOG=no-such-ref run_case 'a clean Git scan fails when git stopped partway' 2 clean '' '' true git "$full_repository"
FAKE_GIT_LOG=no-such-ref run_case 'a finding stays a finding when git stopped partway' 1 finding '' '' true git "$full_repository"
run_case 'missing requested report fails closed' 2 missing-report json "$temporary_directory/report"
run_case 'invalid requested report fails closed' 2 invalid-json json "$temporary_directory/report"
run_case 'valid requested report preserves clean status' 0 valid-json json "$temporary_directory/report"
run_case 'finding with valid JSON remains blocking' 1 finding-json json "$temporary_directory/report"
run_case 'invalid SARIF fails closed' 2 invalid-sarif sarif "$temporary_directory/report"
run_case 'valid empty SARIF remains clean' 0 clean sarif "$temporary_directory/report"
run_case 'string SARIF results fail closed' 2 string-sarif-results sarif "$temporary_directory/report"
run_case 'object SARIF results fail closed' 2 object-sarif-results sarif "$temporary_directory/report"
run_case 'missing SARIF results fail closed' 2 missing-sarif-results sarif "$temporary_directory/report"
run_case 'empty SARIF runs fail closed' 2 empty-sarif-runs sarif "$temporary_directory/report"
run_case 'explicit redaction remains clean' 0 clean '' '' true

printf 'def data: "forged"; def property: "forged";\n' >"$temporary_directory/workflow-command.jq"
annotation_output="$(
  cd -- "$temporary_directory"
  "${scan_env[@]}" \
    FAKE_MODE=finding \
    bash "$action_dir/scan.sh" 2>&1 || true
)"
grep -F '::error file=src/test%3Afile%2C100%25%0D%0A.js,line=7::Secret detected by Gitleaks (rule: test,rule:100%25%0D%0A).' <<<"$annotation_output" >/dev/null
revoke_first='Fix: revoke the secret first'
if [[ "$(grep -cF "$revoke_first" <<<"$annotation_output")" != 1 ]]; then
  echo 'a directory finding does not say once to revoke the secret first' >&2
  exit 1
fi
git_annotations="$(
  "${scan_env[@]}" FAKE_MODE=finding PATH_TO_SCAN="$full_repository" SCAN_MODE=git \
    bash "$action_dir/scan.sh" 2>&1 || true
)"
grep -F 'Secret detected by Gitleaks' <<<"$git_annotations" >/dev/null
if grep -F "$revoke_first" <<<"$git_annotations" >/dev/null; then
  echo 'a history scan repeats the advice that its caller gives' >&2
  exit 1
fi
if grep -F 'raw-test-secret' <<<"$annotation_output" >/dev/null; then
  echo 'SARIF annotation exposed a raw secret' >&2
  exit 1
fi

expect_refused() {
  local name="$1" message="$2" output status=0
  shift 2
  output="$("${scan_env[@]}" FAKE_MODE=clean "$@" bash "$action_dir/scan.sh" 2>&1)" || status=$?
  [[ "$status" == 2 && "$output" == *"::error::$message"* ]] && return 0
  printf '%s: expected exit 2 with %q, got %s\n%s\n' "$name" "$message" "$status" "$output" >&2
  exit 1
}
expect_refused 'missing config' 'config file not found' CONFIG="$temporary_directory/missing.toml"

if [[ "$(uname -s)" == Linux* || "$(uname -s)" == MINGW* ]]; then
  ln -s "$temporary_directory/config.toml" "$temporary_directory/config-link.toml"
  mkdir -- "$temporary_directory/scan-target"
  ln -s "$temporary_directory/scan-target" "$temporary_directory/scan-link"
  mkdir -- "$temporary_directory/report-target"
  ln -s "$temporary_directory/report-target" "$temporary_directory/report-link"
  if [[ -L "$temporary_directory/config-link.toml" && -L "$temporary_directory/scan-link" && -L "$temporary_directory/report-link" ]]; then
    expect_refused 'config symlink' 'gitleaks: config must be a regular, non-symlink file' \
      CONFIG="$temporary_directory/config-link.toml"
    expect_refused 'scan symlink' 'gitleaks: scan path must exist and cannot be a symlink' \
      PATH_TO_SCAN="$temporary_directory/scan-link"
    expect_refused 'report symlink' 'gitleaks: report parent cannot be a symlink' \
      REPORT_FORMAT=json REPORT_PATH="$temporary_directory/report-link/result.json"
  else
    echo 'skip: filesystem does not support test symlinks'
  fi
fi

expect_refused 'out-of-workspace scan' 'gitleaks: scan path must resolve inside GITHUB_WORKSPACE' \
  PATH_TO_SCAN="$action_dir"

standards="$temporary_directory/standards"
git -c init.defaultBranch=main init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
printf '[extend]\nuseDefault = true\n' >"$standards/.gitleaks.toml"
git -C "$standards" add .gitleaks.toml
git -C "$standards" -c user.name='CI Test' -c user.email='ci-test@example.invalid' commit -qm standards
standards_sha="$(git -C "$standards" rev-parse HEAD)"
fallback_workspace="$temporary_directory/fallback-workspace"
mkdir -- "$fallback_workspace" "$temporary_directory/runner-temp"
scan_default_config() {
  (cd "$fallback_workspace" &&
    "${scan_env[@]}" CONFIG=.gitleaks.toml FAKE_MODE=clean GITHUB_WORKSPACE="$fallback_workspace" PATH_TO_SCAN=. \
      RUNNER_TEMP="$temporary_directory/runner-temp" STANDARDS_REF=main STANDARDS_URL="file://$standards" \
      GITHUB_STEP_SUMMARY='' \
      bash "$action_dir/scan.sh" >/dev/null 2>&1)
}
scan_default_config
assert_captured_args 'standards fallback config' \
  dir . --config "$temporary_directory/runner-temp/ci-workflows-standards/$standards_sha/.gitleaks.toml" --no-banner --redact
printf '[extend]\nuseDefault = true\n' >"$fallback_workspace/.gitleaks.toml"
scan_default_config
assert_captured_args 'in-tree config wins' dir . --config .gitleaks.toml --no-banner --redact

grep -F 'REDACT: "true"' "$action_dir/action.yml" >/dev/null
grep -E '^ +TIME_LIMIT: [0-9]+m$' "$action_dir/action.yml" >/dev/null
grep -F "OPTIONS_JSON: \${{ inputs.options-json }}" "$action_dir/action.yml" >/dev/null
grep -F "FULL_BLOBS: \${{ inputs.full-blobs }}" "$action_dir/../download-full-history/action.yml" >/dev/null
