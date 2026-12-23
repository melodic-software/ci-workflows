#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

actions="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
export RUNNER_TEMP="$temporary_directory/runner"
export GH_LOG="$temporary_directory/gh.log"
export ORIGIN="$temporary_directory/origin"
export GITHUB_REPOSITORY=o/r
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset BASE_SETTINGS GITHUB_STEP_SUMMARY STANDARDS_DIR
mkdir -p "$RUNNER_TEMP" "$temporary_directory/bin"

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

git() { command git -c user.name=t -c user.email=t@example.invalid -c init.defaultBranch=main "$@"; }

standards="$temporary_directory/standards"
git init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
mkdir "$standards/.github"
printf 'standards\n' | tee "$standards/.shellcheckrc" >"$standards/.github/actionlint.yaml"
git -C "$standards" add .
git -C "$standards" commit -qm settings
export STANDARDS_URL="file://$standards"

cat >"$temporary_directory/bin/gh" <<'GH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [[ -n "${GH_ERROR:-}" ]]; then
  echo "$GH_ERROR" >&2
  exit 1
fi
for argument in "$@"; do
  case "$argument" in
    repos/o/r/compare/*)
      range="${argument##*/}"
      git -C "$ORIGIN" merge-base "${range%...*}" "${range#*...}"
      exit
      ;;
    repos/o/r/contents/*)
      file="${argument#repos/o/r/contents/}"
      if ! git -C "$ORIGIN" cat-file blob "${file#*ref=}:${file%%\?*}" 2>/dev/null; then
        echo 'gh: Not Found (HTTP 404)' >&2
        exit 1
      fi
      exit
      ;;
  esac
done
exit 9
GH
printf '#!/usr/bin/env bash\nexit 0\n' >"$temporary_directory/bin/sleep"
cat >"$temporary_directory/bin/shellcheck" <<'SHELLCHECK'
#!/usr/bin/env bash
rcfile="${1#--rcfile=}"
echo "linted with $(<"$rcfile")"
[[ "$(<"$rcfile")" != "${REJECTS:-}" ]]
SHELLCHECK
chmod +x "$temporary_directory/bin/"*
export PATH="$temporary_directory/bin:$PATH"

write() {
  if [[ $2 == - ]]; then
    git -C "$ORIGIN" rm -q -- "$1"
  else
    mkdir -p "$ORIGIN/$(dirname "$1")"
    printf '%s\n' "$2" >"$ORIGIN/$1"
    git -C "$ORIGIN" add -- "$1"
  fi
  git -C "$ORIGIN" commit -qm "$1"
}

branch_from_then_move_base() {
  local first="$1" now="$2" path value
  rm -rf -- "$ORIGIN" "$temporary_directory/checkout"
  git init -q "$ORIGIN"
  git -C "$ORIGIN" config uploadpack.allowAnySHA1InWant true
  write tool.sh true
  [[ $first == - ]] || write .shellcheckrc "$first"
  start="$(git -C "$ORIGIN" rev-parse HEAD)"
  git -C "$ORIGIN" checkout -qb change
  shift 2
  for path in "$@"; do
    value="${path#*=}"
    write "${path%%=*}" "$value"
  done
  head="$(git -C "$ORIGIN" rev-parse HEAD)"
  git -C "$ORIGIN" checkout -q main
  write moved true
  [[ $now == "$first" ]] || write .shellcheckrc "$now"
  base="$(git -C "$ORIGIN" rev-parse HEAD)"
  git -C "$ORIGIN" merge -q --no-ff -m merge -X theirs change
  merge="$(git -C "$ORIGIN" rev-parse HEAD)"
  git -C "$ORIGIN" checkout -q --detach
  git -C "$ORIGIN" branch -qf main "$base"
}

checkout() {
  local commit="$1"
  shift
  rm -rf -- "$temporary_directory/checkout"
  git init -q "$temporary_directory/checkout"
  git -C "$temporary_directory/checkout" fetch -q "$@" "file://$ORIGIN" "$commit"
  git -C "$temporary_directory/checkout" checkout -q FETCH_HEAD
}

lint() {
  : >"$GH_LOG"
  rc=0
  out="$(cd "$temporary_directory/checkout" && env RCFILE=.shellcheckrc SHELLCHECK_JOBS=1 GH_TOKEN=t "$@" \
    bash "$actions/${lint_with:-shellcheck}/run.sh" 2>&1)" || rc=$?
  used="$(sed -n 's/^linted with //p' <<<"$out" | paste -sd, -)"
}

expect() {
  local name="$1" expected_rc="$2" expected_used="$3" text="${4:-}"
  if [[ $rc != "$expected_rc" || $used != "$expected_used" || $out != *"$text"* ]]; then
    fail "$name: exit $rc, linted with '$used' (expected $expected_rc, '$expected_used', text '$text'): $out"
  else
    echo "ok: $name"
  fi
}

branch_from_then_move_base strict strict .shellcheckrc=weak
checkout "$merge" --depth 1
pull=(EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base")
lint "${pull[@]}"
expect 'an edit is checked with the base version, then with its own' 0 strict,weak \
  "::notice title=Settings before this change::This change edits .shellcheckrc."
[[ $(wc -l <"$GH_LOG") -eq 1 ]] || fail "a shallow checkout made these requests: $(<"$GH_LOG")"
lint "${pull[@]}" REJECTS=strict
expect 'an edit that only its own version accepts fails' 1 strict 'merge the edit of .shellcheckrc on its own first'
[[ $out == *'correct the code instead'* ]] || fail "the notice does not say what to do when the base fails its own settings: $out"
[[ $out != *queue* ]] || fail "the notice of a pull request talks about the merge queue: $out"
lint "${pull[@]}" REJECTS=weak
expect 'an edit that its own version rejects fails' 1 strict,weak
lint EVENT_NAME=push "GITHUB_SHA=$merge"
expect 'a push uses the file in the tree' 0 weak
lint
expect 'a local run uses the file in the tree' 0 weak
[[ ! -s $GH_LOG ]] || fail 'a push or a local run asked GitHub'

lint "${pull[@]}" GH_ERROR='gh: Bad Gateway (HTTP 502)'
expect 'an unreadable base stops the check' 2 '' "GitHub answered 'gh: Bad Gateway (HTTP 502)'. A change may not be judged by its own settings alone, so this check stops. Fix: re-run the job."
[[ $(wc -l <"$GH_LOG") -eq 3 ]] || fail "a server error was not tried three times: $(<"$GH_LOG")"
lint "${pull[@]}" GH_ERROR='gh: No commit found for the ref (HTTP 404)'
expect 'a base commit that GitHub does not know stops the check' 2 '' 'No commit found'
[[ $(wc -l <"$GH_LOG") -eq 1 ]] || fail "a refused request was repeated: $(<"$GH_LOG")"

checkout "$merge"
lint "${pull[@]}"
expect 'a full checkout is read without GitHub' 0 strict,weak
[[ ! -s $GH_LOG ]] || fail "a full checkout made these requests: $(<"$GH_LOG")"

checkout "$merge" --depth 1
event="$temporary_directory/event.json"
queue=(EVENT_NAME=merge_group "GITHUB_SHA=$merge" "BASE_SHA=$head" "GITHUB_EVENT_PATH=$event")
printf '{"merge_group":{"base_ref":"refs/heads/main"}}\n' >"$event"
lint "${queue[@]}"
expect 'settings that an entry ahead loosened are checked after those of the target branch' 0 strict,weak \
  'This merge group edits .shellcheckrc.'
[[ $out == *'first with .shellcheckrc as it is at the tip of main'* ]] || fail "the notice does not name the target branch: $out"
[[ $(wc -l <"$GH_LOG") -eq 1 ]] || fail "a merge group made these requests: $(<"$GH_LOG")"
lint "${queue[@]}" REJECTS=strict
expect 'an entry that only the settings of an entry ahead accept is told to wait for that entry' 1 strict \
  'If your pull request does not touch .shellcheckrc, one ahead of it in the queue does: wait until that one has merged or left the queue, then queue yours again.'
git -C "$temporary_directory/checkout" fetch -q --depth 1 "file://$ORIGIN" main:refs/remotes/origin/main
lint "${queue[@]}"
expect 'a merge group reads a target branch it has without GitHub' 0 strict,weak \
  "first with .shellcheckrc as it is at the base commit ${base:0:9}"
[[ ! -s $GH_LOG ]] || fail "a merge group with its target branch made these requests: $(<"$GH_LOG")"
for payload in '{"merge_group":{}}' ''; do
  printf '%s' "$payload" >"$event"
  lint "${queue[@]}"
  expect "a merge group with the payload '$payload' stops the check" 2 '' 'the merge_group event names no target branch'
done
lint "${queue[@]}" GITHUB_EVENT_PATH=
expect 'a merge group without a payload stops the check' 2 '' 'the merge_group event names no target branch'

checkout "$head" --depth 1
lint "${pull[@]}"
expect 'a checkout of the pull request head uses the common commit' 0 strict,weak
grep -qF "compare/$base...$head" "$GH_LOG" || fail "the common commit was not asked for: $(<"$GH_LOG")"

branch_from_then_move_base first now other=1
checkout "$merge" --depth 1
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$start"
expect 'an old base commit in the event does not count as an edit' 0 now

branch_from_then_move_base strict strict other=1
checkout "$merge" --depth 1
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'unchanged settings are used once' 0 strict

branch_from_then_move_base strict strict .shellcheckrc=-
checkout "$merge" --depth 1
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'a removed file still applies, then standards' 0 strict,standards 'This change removes .shellcheckrc.'

branch_from_then_move_base - - .shellcheckrc=weak
checkout "$merge" --depth 1
pull=(EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base")
lint "${pull[@]}"
expect 'a first file is checked after standards' 0 standards,weak 'This change adds .shellcheckrc.'
lint "${pull[@]}" STANDARDS_URL="file://$temporary_directory/absent" STANDARDS_DIR="$temporary_directory/none"
expect 'unreachable standards stop the check of a first file' 2 '' 'failed after 3 tries'

branch_from_then_move_base - - other=1
checkout "$merge" --depth 1
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'no file on either side uses standards once' 0 standards

branch_from_then_move_base strict strict .shellcheckrc=- 'lint settings/rc=weak'
checkout "$merge" --depth 1
pull=(EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base")
lint "${pull[@]}" RCFILE='lint settings/rc'
expect 'a file moved to another path counts as a first file' 0 standards,weak 'This change adds lint settings/rc.'
lint "${pull[@]}" RCFILE=../rc
expect 'a path outside the repository stops the check' 2 '' '../rc is outside this repository'

cat >"$temporary_directory/bin/actionlint" <<'ACTIONLINT'
#!/usr/bin/env bash
echo "linted with $(<"$2")"
ACTIONLINT
chmod +x "$temporary_directory/bin/actionlint"
actionlint_after() {
  local before="$1"
  shift
  branch_from_then_move_base - - other=1
  git -C "$ORIGIN" checkout -q main
  for path in $before; do write "${path%%=*}" "${path#*=}"; done
  base="$(git -C "$ORIGIN" rev-parse HEAD)"
  for path in "$@"; do write "${path%%=*}" "${path#*=}"; done
  head="$(git -C "$ORIGIN" rev-parse HEAD)"
  merge="$(git -C "$ORIGIN" commit-tree -p "$base" -p "$head" -m merge "$head^{tree}")"
  git -C "$ORIGIN" branch -qf merge "$merge"
  checkout "$merge" --depth 1
  lint_with=actionlint lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
}
yaml=.github/actionlint.yaml
yml=.github/actionlint.yml
actionlint_after "$yml=strict" "$yaml=weak"
expect 'a .yaml added next to a .yml is checked after the .yml' 0 strict,weak "first with $yml as it is at the base commit"
actionlint_after "$yaml=strict $yml=weak" "$yaml=-"
expect 'a .yaml removed next to a .yml still applies first' 0 strict,weak "first with $yaml as it is at the base commit"
actionlint_after "$yml=strict" "$yml=-" "$yaml=weak"
expect 'a .yml renamed to .yaml and loosened is checked after the .yml' 0 strict,weak
actionlint_after "$yml=strict" "$yml=-" "$yaml=strict"
expect 'a plain rename to .yaml is checked once' 0 strict
actionlint_after "$yml=strict" other=2
expect 'an unchanged .yml is used once' 0 strict
actionlint_after '' "$yaml=weak"
expect 'a first actionlint file is checked after standards' 0 standards,weak

branch_from_then_move_base strict strict other=1
checkout "$merge" --depth 1
printf '.shellcheckrc text eol=crlf\n' >"$temporary_directory/checkout/.git/info/attributes"
printf 'strict\r\n' >"$temporary_directory/checkout/.shellcheckrc"
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'a line ending written by the checkout is not an edit' 0 $'strict\r'

if ((failures > 0)); then
  printf '%d base settings test(s) failed\n' "$failures"
  exit 1
fi
echo 'base settings tests passed'
