#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixtures="$action_directory/fixtures"
run_sh="${RUN_SH:-$action_directory/run.sh}"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
rc=
out=
fail() {
  printf 'FAIL: %s\n  rc=%s\n  out:\n%s\n' "$1" "$rc" "$out" | head -n 40
  failures=$((failures + 1))
}

version=$(awk '/^  version:/{f=1} f && /^    default:/{print $2; exit}' "$action_directory/action.yml")
sha256=$(awk '/^  sha256:/{f=1} f && /^    default:/{print $2; exit}' "$action_directory/action.yml")
sha256_arm64=$(awk '/^[[:space:]]+SHA256_ARM64:[[:space:]]*/{print $2; exit}' "$action_directory/action.yml")

fake_bin="$temporary_directory/fake-bin"
scenario="$temporary_directory/scenario"
mkdir -p -- "$fake_bin" "$scenario"
cat >"$fake_bin/zizmor" <<'FAKE'
#!/usr/bin/env bash
if [[ "$1" == --version ]]; then
  echo "zizmor ${FAKE_VERSION:?}"
  exit 0
fi
printf '%s\n' "$*" >>"$FAKE/calls"
printf 'GH_TOKEN=%s ZIZMOR_TOKEN=%s\n' "${GH_TOKEN:-}" "${ZIZMOR_TOKEN:-unset}" >>"$FAKE/env"
run=online
[[ " $* " == *' --no-online-audits '* ]] && run=offline
[[ -f "$FAKE/$run.json" ]] && cat -- "$FAKE/$run.json"
[[ -f "$FAKE/$run.err" ]] && cat -- "$FAKE/$run.err" >&2
exit "$(cat -- "$FAKE/$run.rc" 2>/dev/null || echo 0)"
FAKE
chmod +x "$fake_bin/zizmor"

workspace="$temporary_directory/workspace"
mkdir -p -- "$workspace/.github/workflows"
printf 'on: push\n' >"$workspace/.github/workflows/planted.yml"
git -C "$workspace" init -q
git -C "$workspace" add -A

stage() {
  printf '%s\n' "$2" >"$scenario/$1.rc"
  if [[ -n "${3:-}" ]]; then cp -- "$3" "$scenario/$1.json"; else printf '[]\n' >"$scenario/$1.json"; fi
  if [[ -n "${4:-}" ]]; then cp -- "$4" "$scenario/$1.err"; else : >"$scenario/$1.err"; fi
}
reset() {
  rm -f -- "${scenario:?}"/*
  : >"$scenario/calls"
  stage online 0
  stage offline 0
}
empty="$temporary_directory/empty"
: >"$empty"
api_error() {
  printf '1\n' >"$scenario/online.rc"
  cp -- "$empty" "$scenario/online.json"
  cp -- "$fixtures/errors/$1.stderr" "$scenario/online.err"
}

run_lane() {
  rc=0
  out="$(cd "${lane_dir:-$workspace}" && env PATH="$fake_bin:$PATH" FAKE="$scenario" FAKE_VERSION="$version" \
    ZIZMOR="$fake_bin/zizmor" VERSION="$version" PATHS=.github/workflows FAIL_ON_SEVERITY=low \
    RUNNER_TEMP="$temporary_directory" ZIZMOR_TOKEN=the-token "$@" bash "$run_sh" 2>&1)" || rc=$?
}

refused_before_audit() {
  run_lane "${@:2}"
  [[ $rc -eq 2 && $(wc -l <"$scenario/calls") -eq 0 ]] || fail "$1"
}

expected_findings='::error file=.github/workflows/planted.yml,line=9,title=zizmor artipacked (medium)::credential persistence through GitHub Actions artifacts https://docs.zizmor.sh/audits/#artipacked
::error file=.github/workflows/planted.yml,line=11,title=zizmor template-injection (high)::code injection via template expansion https://docs.zizmor.sh/audits/#template-injection
::error file=.github/workflows/planted.yml,line=9,title=zizmor unpinned-uses (high)::unpinned action reference https://docs.zizmor.sh/audits/#unpinned-uses'

reset
stage online 14 "$fixtures/findings.json"
run_lane
[[ "$(grep "^::error" <<<"$out")" == "$expected_findings" ]] || fail 'each finding prints as one error line with its file, 1-based line, rule, severity and docs link'
[[ $rc -eq 1 ]] || fail 'findings at the threshold fail the run'
[[ $(wc -l <"$scenario/calls") -eq 1 && "$(cat "$scenario/calls")" != *--no-online-audits* ]] || fail 'the normal path runs zizmor once, online'
[[ "$(cat "$scenario/calls")" == *--format=json-v1*--strict-collection*--persona=regular* ]] || fail 'zizmor gets json-v1 output, the regular persona and strict collection'
[[ "$(cat "$scenario/calls")" == *"--cache-dir=$temporary_directory/zizmor."*"/cache "* ]] || fail 'zizmor gets a per-run --cache-dir under RUNNER_TEMP'
[[ "$out" == *"zizmor summary: findings=3 threshold=low audits=online duration="*"s result=findings"* ]] || fail 'the summary line counts the findings and names the threshold and audits'
[[ "$(cat "$scenario/env")" == "GH_TOKEN=the-token ZIZMOR_TOKEN=unset" ]] || fail 'the token reaches zizmor as GH_TOKEN and nowhere else'

reset
stage online 14 "$fixtures/findings.json"
run_lane ANNOTATE_FILES=false ANNOTATE_REPOSITORY=octo/caller
[[ "$(grep -m1 "^::error" <<<"$out")" == '::error title=zizmor artipacked (medium) octo/caller%3A.github/workflows/planted.yml%3A9::credential persistence through GitHub Actions artifacts https://docs.zizmor.sh/audits/#artipacked' ]] ||
  fail 'with ANNOTATE_FILES=false a finding names repository, path and line in its title and sets no file or line'
[[ "$out" != *"::error file="* ]] || fail 'with ANNOTATE_FILES=false no error line carries file='

reset
jq '.[0].ignored = true' "$fixtures/findings.json" >"$temporary_directory/ignored.json"
stage online 14 "$temporary_directory/ignored.json"
run_lane
[[ $(grep -c '^::error' <<<"$out") -eq 2 && "$out" != *artipacked* && "$out" == *"findings=2 "* ]] || fail 'a finding marked ignored prints no error line'

reset
jq '[range(12) as $i | .[2] | .locations[1].concrete.location.start_point.row = $i]' \
  "$fixtures/findings.json" >"$temporary_directory/twelve.json"
stage online 14 "$temporary_directory/twelve.json"
run_lane
[[ $(grep -c '^::error' <<<"$out") -eq 12 ]] || fail 'more than ten findings each print their own error line'

reset
printf '[{"ident":"x","desc":"a: b, c\\r\\nd 100%%","url":"u","ignored":false,"determinations":{"severity":"Low"},"locations":[{"symbolic":{"kind":"Primary","key":{"Local":{"verbatim_path":"dir,a/b:c\\r\\n100%%.yml"}}},"concrete":{"location":{"start_point":{"row":0}}}}]}]\n' \
  >"$temporary_directory/escape.json"
stage online 12 "$temporary_directory/escape.json"
run_lane
[[ "$out" == *"::error file=dir%2Ca/b%3Ac%0D%0A100%25.yml,line=1,title=zizmor x (low)::a: b, c%0D%0Ad 100%25 u"* ]] || fail 'workflow-command properties and data are escaped'

printf 'def data: "forged"; def property: "forged";\n' >"$workspace/workflow-command.jq"
expected="$out"
run_lane
rm -- "$workspace/workflow-command.jq"
[[ "$(grep '^::error' <<<"$out")" == "$(grep '^::error' <<<"$expected")" ]] || fail 'a workflow-command.jq in the audited repository does not replace the escaping'

for row in 'never 14 0' 'low 0 0' 'low 11 1' 'medium 12 0' 'medium 13 1' 'high 13 0' 'high 14 1'; do
  read -r threshold code want <<<"$row"
  reset
  stage online "$code" "$fixtures/findings.json"
  run_lane FAIL_ON_SEVERITY="$threshold"
  [[ $rc -eq $want ]] || fail "threshold $threshold with zizmor exit $code exits $want"
  [[ $(grep -c '^::error' <<<"$out") -eq 3 ]] || fail "threshold $threshold with zizmor exit $code still prints every finding"
done

reset
stage online 3
run_lane
[[ $rc -eq 2 && "$out" == *"title=zizmor failed::zizmor exited 3"* ]] || fail 'any exit code outside 0 and 11-14 fails as untrusted'

reset
stage online 0 "$empty"
run_lane
[[ $rc -eq 2 ]] || fail 'output that is not a json-v1 array fails as untrusted'

reset
printf 'fatal: failed to load input .github/workflows/a.yml\n' >"$temporary_directory/load.err"
stage online 1 "$empty" "$temporary_directory/load.err"
run_lane
[[ $rc -eq 2 && $(wc -l <"$scenario/calls") -eq 1 ]] || fail 'an error that is not a GitHub API error fails without a rerun'

for row in \
  'api-429 the GitHub API returned HTTP 429' \
  'api-503 the GitHub API returned HTTP 503' \
  'connect-refused no response from the GitHub API: Connection refused (os error 111)' \
  'connect-timeout no response from the GitHub API: Connection timed out (os error 110)' \
  'closed-without-response no response from the GitHub API: the connection closed before a response'; do
  read -r fixture reason <<<"$row"
  reset
  api_error "$fixture"
  run_lane
  [[ $(wc -l <"$scenario/calls") -eq 2 && "$(sed -n 2p "$scenario/calls")" == *--no-online-audits* ]] || fail "$fixture reruns offline once"
  [[ $rc -eq 0 && "$out" == *"::error title=zizmor online audits not run::$reason; impostor-commit, known-vulnerable-actions and ref-confusion did not run"* ]] || fail "$fixture passes a clean offline rerun with the degraded error line"
  [[ "$out" == *"audits=degraded"*"result=pass"* ]] || fail "$fixture is summarized as degraded"
done

for row in \
  'api-401 the GitHub API returned HTTP 401' \
  'api-403 the GitHub API returned HTTP 403' \
  'git-403-url-500 the GitHub API returned HTTP 403' \
  'api-408 the GitHub API returned HTTP 408' \
  'dns the GitHub API connection failed: failed to lookup address information' \
  'tls-unknown-issuer the GitHub API connection failed: invalid peer certificate: UnknownIssuer'; do
  read -r fixture reason <<<"$row"
  reset
  api_error "$fixture"
  run_lane
  [[ $rc -eq 2 && $(wc -l <"$scenario/calls") -eq 1 ]] || fail "$fixture fails without a rerun"
  [[ "$out" == *"::error title=zizmor failed::$reason"* ]] || fail "$fixture names its cause"
  [[ "$out" != *"online audits not run"* ]] || fail "$fixture prints no degraded line"
done

reset
api_error api-503
stage offline 14 "$fixtures/findings.json"
run_lane
[[ $rc -eq 1 && $(grep -c '^::error' <<<"$out") -eq 4 && "$out" == *"online audits not run"* ]] || fail 'a degraded run with findings at the threshold fails and prints them'

reset
api_error api-503
stage offline 1 "$empty" "$fixtures/errors/api-503.stderr"
run_lane
[[ $rc -eq 2 && $(wc -l <"$scenario/calls") -eq 2 ]] || fail 'an error in the offline rerun fails, even one that reads like an outage'

reset
api_error api-429
run_lane DEGRADED_FAILS=true
[[ $rc -eq 1 && "$out" == *"online audits not run"* && "$out" == *"result=degraded"* ]] || fail 'degraded-fails turns a clean degraded run into a failure'

reset
run_lane DEGRADED_FAILS=true
[[ $rc -eq 0 && "$out" == *"result=pass"* ]] || fail 'degraded-fails leaves a clean online run passing'

github_output="$temporary_directory/github-output"
written() {
  : >"$github_output"
  run_lane GITHUB_OUTPUT="$github_output" "${@:3}"
  [[ "$(<"$github_output")" == "result=$1" ]] || fail "$2"
}
reset
written pass 'a clean run writes result=pass to GITHUB_OUTPUT'
stage online 14 "$fixtures/findings.json"
written findings 'findings at the threshold write result=findings'
reset
api_error api-429
written degraded 'a degraded run failed by degraded-fails writes result=degraded' DEGRADED_FAILS=true
reset
api_error api-401
written error 'an API error writes result=error'
reset
written error 'an input error writes result=error' FAIL_ON_SEVERITY=critical

reset
refused_before_audit 'an unknown threshold fails before zizmor runs' FAIL_ON_SEVERITY=critical
refused_before_audit 'an unknown persona fails before zizmor runs' PERSONA=strict
reset
run_lane PERSONA=pedantic
[[ $rc -eq 0 && "$(cat "$scenario/calls")" == *"--persona=pedantic"* ]] || fail 'persona=pedantic reaches zizmor as --persona=pedantic'
reset
run_lane PERSONA=auditor
[[ $rc -eq 0 && "$(cat "$scenario/calls")" == *"--persona=auditor"* ]] || fail 'persona=auditor reaches zizmor as --persona=auditor'
reset
refused_before_audit 'a binary other than the pinned version fails before it audits' FAKE_VERSION=1.0.0
refused_before_audit 'a config that does not exist fails before zizmor runs' CONFIG=/nonexistent/zizmor.yml
refused_before_audit 'an empty token fails before zizmor runs' ZIZMOR_TOKEN=
printf 'rules: {}\n' >"$temporary_directory/zizmor.yml"
run_lane CONFIG="$temporary_directory/zizmor.yml"
[[ "$(cat "$scenario/calls")" == *"--config=$temporary_directory/zizmor.yml"* ]] || fail 'the config reaches zizmor as --config'

reset
run_lane PATHS='.github/workflows .github/actions'
[[ $rc -eq 0 && "$(cat "$scenario/calls")" == *"-- .github/workflows/planted.yml" ]] || fail 'an absent .github/actions is skipped'
mkdir -p -- "$workspace/.github/actions/a"
: >"$workspace/.github/actions/a/action.yml"
git -C "$workspace" add -A
reset
run_lane PATHS='.github/workflows .github/actions'
[[ "$(cat "$scenario/calls")" == *"-- .github/actions/a/action.yml .github/workflows/planted.yml" ]] || fail 'a present .github/actions is audited'
git -C "$workspace" rm -rqf .github/actions
reset
run_lane PATHS='missing-dir'
[[ "$(cat "$scenario/calls")" == *"-- missing-dir" ]] || fail 'a caller path that does not exist still reaches zizmor'
reset
refused_before_audit 'paths with no input fail before zizmor runs' PATHS=' '
mkdir -p -- "$workspace/docs"
reset
run_lane PATHS=docs
[[ $rc -eq 2 && ! -s "$scenario/calls" && "$out" == *'::error title=zizmor input::paths (docs) holds no tracked workflow'*'Fix: '*'Not a fix: '* ]] || fail 'paths without a file to audit fail before zizmor runs and name the fix'

cat >"$workspace/.github/workflows/ignores.yml" <<'EOF'
on: push
jobs:
  j:
    steps:
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses] the org pins first-party actions by tag
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses]
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses,ref-confusion] v1.2.3
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses] 0123456789abcdef0123456789abcdef01234567
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses]see the doc
      # the org pins first-party actions by tag
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses]
      # zizmor: ignore[artipacked]
      - uses: a/b@v1 # zizmor: ignore[unpinned-uses]
      - uses: a/b@v1 # v1.2.3 zizmor: ignore[unpinned-uses] see docs/zizmor.md
EOF
git -C "$workspace" add -A
expected_reasons='::error file=.github/workflows/ignores.yml,line=6,title=zizmor ignore without a reason::unpinned-uses needs a reason after ] or on the line above
::error file=.github/workflows/ignores.yml,line=7,title=zizmor ignore without a reason::unpinned-uses,ref-confusion needs a reason after ] or on the line above
::error file=.github/workflows/ignores.yml,line=8,title=zizmor ignore without a reason::unpinned-uses needs a reason after ] or on the line above
::error file=.github/workflows/ignores.yml,line=9,title=zizmor ignore without a reason::unpinned-uses needs a reason after ] or on the line above
::error file=.github/workflows/ignores.yml,line=12,title=zizmor ignore without a reason::artipacked needs a reason after ] or on the line above
::error file=.github/workflows/ignores.yml,line=13,title=zizmor ignore without a reason::unpinned-uses needs a reason after ] or on the line above'

reset
run_lane FAIL_ON_SEVERITY=never
[[ "$(grep "^::error" <<<"$out")" == "$expected_reasons" ]] || fail 'each reason-less ignore prints an error line'
[[ $rc -eq 1 ]] || fail 'a reason-less ignore fails even at threshold never'
reset
run_lane FAIL_ON_SEVERITY=never ANNOTATE_FILES=false ANNOTATE_REPOSITORY=octo/caller
[[ "$(grep -m1 "^::error" <<<"$out")" == '::error title=zizmor ignore without a reason octo/caller%3A.github/workflows/ignores.yml%3A6::unpinned-uses needs a reason after ] or on the line above' ]] ||
  fail 'with ANNOTATE_FILES=false a reason-less ignore names repository, path and line in its title'

outside="$temporary_directory/outside"
mkdir -p -- "$outside/.github/workflows"
reset
run_lane PATHS="$outside/.github/workflows"
[[ $rc -eq 2 && $out == *'is not in a Git checkout'* ]] || fail 'the reason check fails when a target is outside a Git checkout'

scope="$temporary_directory/scope"
plant_scope_tree() {
  local root=$1 file body
  for file in .github/workflows/ci.yml .github/workflows/other.yaml .github/actions/a/action.yml \
    .github/actions/b/action.yaml .github/dependabot.yml .github/notes.yml \
    plugins/p/fixtures/case/repo/.github/workflows/ci.yml plugins/p/fixtures/case/repo/action.yml \
    tools/action.yml docs/workflows/x.yml .pre-commit-config.yaml .pre-commit-hooks.yaml \
    plugins/p/.pre-commit-config.yaml plugins/p/dependabot.yml; do
    case $file in
      */action.y*ml) body=$'name: A\ndescription: d\nruns:\n  using: composite\n  steps:\n    - run: "true"\n      shell: bash' ;;
      */dependabot.yml) body=$'version: 2\nupdates: []' ;;
      *.pre-commit-config.yaml) body=$'repos:\n  - repo: local\n    hooks:\n      - id: x\n        name: x\n        entry: x\n        language: system' ;;
      *.pre-commit-hooks.yaml) body=$'- id: x\n  name: x\n  entry: x\n  language: system' ;;
      *) body=$'on: push\npermissions: {}\njobs:\n  j:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"' ;;
    esac
    mkdir -p -- "$root/$(dirname -- "$file")"
    printf '%s # zizmor: ignore[unpinned-uses]\n' "$body" >"$root/$file"
  done
  git -C "$root" init -q
  git -C "$root" add -A
}
plant_scope_tree "$scope"
flagged() {
  lane_dir=$scope run_lane PATHS="$1" FAIL_ON_SEVERITY=never
  got=$(sed -nE 's/^::error file=([^,]+),.*title=zizmor ignore without a reason.*/\1/p' <<<"$out" | sort | paste -sd ' ' -)
}
reset
flagged .
[[ "$got" == ".github/actions/a/action.yml .github/actions/b/action.yaml .github/dependabot.yml .github/workflows/ci.yml .github/workflows/other.yaml .pre-commit-config.yaml .pre-commit-hooks.yaml plugins/p/fixtures/case/repo/action.yml tools/action.yml" ]] || fail 'paths . (a Git root) checks its own workflow, dependabot and pre-commit files and every action'
flagged .github
[[ "$got" == ".github/actions/a/action.yml .github/actions/b/action.yaml .github/dependabot.yml .github/workflows/ci.yml .github/workflows/other.yaml" ]] || fail 'paths .github checks only what lies under it'
flagged plugins
[[ "$got" == "plugins/p/.pre-commit-config.yaml plugins/p/dependabot.yml plugins/p/fixtures/case/repo/.github/workflows/ci.yml plugins/p/fixtures/case/repo/action.yml" ]] || fail 'a directory that is not a Git root checks its nested fixture repository workflows'
flagged tools/action.yml
[[ "$got" == "tools/action.yml" ]] || fail 'a file input is checked itself'

printf '%s\n' .github/workflows/ci.yml '.github/workflows/ü "x.yml' >"$scope/.gitignore"
cp -- "$scope/.github/workflows/ci.yml" "$scope/.github/workflows/ü \"x.yml"
git -C "$scope" add -f .gitignore '.github/workflows/ü "x.yml'
reset
flagged .
[[ "$(cat "$scenario/calls")" == *'-- .github/actions/a/action.yml '*' .github/workflows/ci.yml '*' .github/workflows/ü "x.yml '* ]] || fail 'zizmor is given the tracked files by name, never a directory whose ignore rules it would apply'
[[ "$got" == *'.github/workflows/ü "x.yml'* ]] || fail 'the reason check reads a workflow whose name Git quotes'

capture_cases=()
# shellcheck source=fixtures/capture.sh
. "$fixtures/capture.sh"
sed 's/Name or service not known$/Temporary failure in name resolution/' "$fixtures/errors/dns.stderr" >"$temporary_directory/dns-unanswered.raw"
capture_normalize <"$temporary_directory/dns-unanswered.raw" >"$temporary_directory/dns-unanswered.stderr"
cmp -s "$temporary_directory/dns-unanswered.stderr" "$fixtures/errors/dns.stderr" ||
  fail 'a failed lookup reads the same whether a DNS server denies the name or none answers'

live="$temporary_directory/live"
mkdir -p -- "$live/runner-temp"
install_log="$live/install.log"
host_arch="X64"
case "$(uname -m)" in
  aarch64 | arm64) host_arch="ARM64" ;;
  *) ;;
esac
if ! env RUNNER_TEMP="$live/runner-temp" GITHUB_PATH="$live/github-path" RUNNER_OS=Linux RUNNER_ARCH="$host_arch" \
  URL="https://github.com/zizmorcore/zizmor/releases/download/v$version/zizmor-x86_64-unknown-linux-gnu.tar.gz" \
  SHA256="$sha256" \
  URL_ARM64="https://github.com/zizmorcore/zizmor/releases/download/v$version/zizmor-aarch64-unknown-linux-gnu.tar.gz" \
  SHA256_ARM64="$sha256_arm64" BIN=zizmor ARCHIVE_MEMBER=zizmor \
  bash "$action_directory/../_shared/install-release.sh" >"$install_log" 2>&1; then
  cat -- "$install_log"
  fail "the pinned zizmor $version did not install"
  printf '%s check(s) failed\n' "$failures"
  exit 1
fi
zizmor="$live/runner-temp/ci-workflows/bin/zizmor"
printf '#!/usr/bin/env bash\nexport ZIZMOR_OFFLINE=true\nexec %q "$@"\n' "$zizmor" >"$live/offline-zizmor"
chmod +x "$live/offline-zizmor"
[[ "$("$zizmor" --version)" == "zizmor $version" ]] || fail "the installed binary reports the pinned version $version"

plant() {
  mkdir -p -- "$1/.github/workflows"
  cat >"$1/.github/workflows/$2"
}
plant "$live/findings" planted.yml <<'EOF'
name: Planted
on:
  pull_request:
permissions: {}
jobs:
  planted:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4 # zizmor: ignore[unpinned-uses] fixture reason
      - run: echo "${{ github.event.pull_request.title }}"
EOF
offline() {
  rc=0
  (cd "$1" && "$zizmor" --offline --format=json-v1 --color=never --persona=regular "$2" \
    >"$live/out.json" 2>"$live/out.err") || rc=$?
}
offline "$live/findings" .github/workflows/planted.yml
cmp -s <(cat -- "$live/out.json" && echo) "$fixtures/findings.json" || fail 'json-v1 output plus the one final newline the fixture adds is the findings fixture, byte for byte'
jq -e 'all(.[]; (.ident | type == "string") and (.desc | type == "string")
  and (.url | type == "string") and (.ignored | type == "boolean")
  and (.determinations.severity | type == "string")
  and any(.locations[]; .symbolic.kind == "Primary"
    and (.symbolic.key.Local.verbatim_path | type == "string")
    and (.concrete.location.start_point.row | type == "number")))' "$live/out.json" >/dev/null ||
  fail 'json-v1 keeps the keys run.sh reads'
rows=$(jq -c '[.[] | select(.ident == "unpinned-uses") | .locations[]
  | select(.symbolic.kind == "Primary") | .concrete.location.start_point.row]' "$live/out.json")
[[ "$rows" == "[8]" ]] || fail 'json-v1 rows are 0-based: unpinned-uses on line 9 is row 8'
counts=$(jq -c '[([.[] | select(.ident == "unpinned-uses")] | length), ([.[] | select(.ignored)] | length)]' "$live/out.json")
[[ "$counts" == "[1,0]" ]] || fail 'an ignored finding is left out of json-v1 output'

steps_job=$'    runs-on: ubuntu-24.04\n    steps:\n'
pin=0123456789abcdef0123456789abcdef01234567
for code in 11 12 13 14; do
  case $code in
    11) job="$steps_job      - uses: pypa/gh-action-pypi-publish@$pin # v1.0.0"$'\n        with:\n          password: ${{ secrets.PYPI }}' ;;
    12) job="$steps_job      - uses: ./.github/actions/x" ;;
    13) job="    secrets: inherit"$'\n'"    uses: o/r/.github/workflows/x.yml@$pin" ;;
    *) job="$steps_job      - uses: actions/checkout@v4" ;;
  esac
  printf 'on: push\npermissions: {}\njobs:\n  j:\n%s\n' "$job" | plant "$live/exit-$code" w.yml
  offline "$live/exit-$code" .github/workflows/w.yml
  [[ $rc -eq $code ]] || fail "json-v1 output exits $code for its highest severity"
done

unversioned='s/zizmor v[0-9]+\.[0-9]+\.[0-9]+/zizmor vX.Y.Z/'
capture_certs "$live"
for entry in "${capture_cases[@]}"; do
  read -r name status scope_kind uses mode <<<"$entry"
  capture_case "$zizmor" "$live" "$name" "$status" "$scope_kind" "$uses" "$mode"
  [[ "$(<"$live/$name.rc")" == 1 && ! -s "$live/$name.stdout" ]] || fail "$name: an API error exits 1 with empty stdout"
  cmp -s <(sed -E "$unversioned" -- "$live/$name.stderr") <(sed -E "$unversioned" -- "$fixtures/errors/$name.stderr") ||
    fail "$name: the error text, version banner aside, is the committed fixture (re-record with fixtures/capture.sh)"
done
for name in api-408 api-429 api-503; do
  [[ $(grep -c "^GET /api/v3/advisories" "$live/$name.requests") -ge 2 ]] || fail "$name is retried by zizmor before it reports the error"
done
for name in api-401 api-403; do
  [[ $(grep -c "^GET /api/v3/advisories" "$live/$name.requests") -eq 1 ]] || fail "$name is not retried"
done
! grep -qiE "ratelimit|retry-after|rate limit" "$live/api-403.raw" || fail 'a 403 carrying rate-limit headers surfaces no rate-limit signal'
grep -qF "tcp connect error" "$live/connect-refused.raw" || fail 'a refused connection reads as a tcp connect error'

scope="$live/scope"
plant_scope_tree "$scope"
for input in . .github plugins; do
  want=$(cd "$scope" && "$zizmor" --offline --format=json-v1 --color=never "$input" 2>&1 >/dev/null |
    sed -nE 's/.*completed (\.\/)?//p' | sort | paste -sd ' ' -)
  reset
  flagged "$input"
  [[ -n "$want" && "$got" == "$want" ]] || fail "paths $input: the reason check reads exactly the files zizmor collects"
done

hidden="$live/hidden"
plant "$hidden" ok.yml <<'EOF'
on: push
permissions: {}
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: "true"
EOF
plant "$hidden" evil.yml <"$live/findings/.github/workflows/planted.yml"
git -C "$hidden" init -q
git -C "$hidden" add -A
audit_hidden() {
  lane_dir=$hidden run_lane ZIZMOR="$live/offline-zizmor" PATHS="$1"
  errors=$(sed -nE 's|^::error file=(\./)?|file=|p' <<<"$out" | sort)
}
audit_hidden .
unhidden=$errors
[[ $rc -eq 1 && "$unhidden" == *'file=.github/workflows/evil.yml,'* ]] || fail 'a dangerous workflow is reported when nothing ignores it'
audited_once() {
  audit_hidden "$1"
  [[ $rc -eq 1 && "$errors" == "$unhidden" ]] || fail "paths $1: a tracked workflow is audited once although it is hidden by $2"
}
for rule in 'evil.yml' $'evil.yml\t' '{evil,other}.yml'; do
  printf '%s\n' "$rule" >"$hidden/.gitignore"
  audited_once . "the .gitignore rule $(printf '%q' "$rule")"
done
mv -- "$hidden/.gitignore" "$hidden/rules.txt"
ln -s rules.txt "$hidden/.gitignore"
audited_once . 'a symlinked .gitignore'
rm -- "$hidden/.gitignore"
printf 'evil.yml\n' >"$hidden/.github/workflows/.gitignore"
for input in . .github .github/workflows; do
  audited_once "$input" '.github/workflows/.gitignore'
done
rm -- "$hidden/.github/workflows/.gitignore"
mkdir -p -- "$hidden/node_modules/x"
printf 'node_modules/\n' >"$hidden/.gitignore"
printf 'runs: [\n' >"$hidden/node_modules/x/action.yml"
audit_hidden .
[[ $rc -eq 1 && "$errors" == "$unhidden" ]] || fail 'an untracked action in an ignored directory is not read'

if ((failures != 0)); then
  printf '%s check(s) failed\n' "$failures"
  exit 1
fi
echo "zizmor run.sh: all checks passed"
