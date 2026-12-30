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
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"
unset BASE_SETTINGS GITHUB_STEP_SUMMARY STANDARDS_DIR
mkdir -p "$RUNNER_TEMP" "$temporary_directory/bin"

failures=0
also_on_base=()
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

git() { command git -c user.name=t -c user.email=t@example.invalid -c init.defaultBranch=main "$@"; }

standards="$temporary_directory/standards"
git init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
mkdir -p "$standards/.github" "$standards/components/lefthook/lib"
cat >"$standards/components/lefthook/lib/shell-files.sh" <<'RULE'
is_shell_file() { [[ "$1" == *.sh ]]; }
RULE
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
read -r settings <"$rcfile"
echo "linted with $settings"
while [[ $1 != -- ]]; do shift; done
echo "linted files ${*:2}"
[[ "$settings" != "${REJECTS:-}" ]]
SHELLCHECK
chmod +x "$temporary_directory/bin/"*
export PATH="$temporary_directory/bin:$PATH"

write() {
  if [[ $2 == - ]]; then
    git -C "$ORIGIN" rm -q -- "$1"
  else
    mkdir -p "$ORIGIN/$(dirname "$1")"
    if [[ $2 == 'link to '* ]]; then
      ln -s "${2#link to }" "$ORIGIN/$1"
    else
      printf '%s\n' "$2" >"$ORIGIN/$1"
    fi
    git -C "$ORIGIN" add -- "$1"
  fi
  git -C "$ORIGIN" commit -qm "$1"
}

strict_and_follows_sources=$'strict\nexternal-sources=true'

branch_from_then_move_base() {
  local first="$1" now="$2" path value
  rm -rf -- "$ORIGIN" "$temporary_directory/checkout"
  git init -q "$ORIGIN"
  git -C "$ORIGIN" config uploadpack.allowAnySHA1InWant true
  write tool.sh true
  for path in "${also_on_base[@]}"; do
    write "${path%%=*}" "${path#*=}"
  done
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
  read_files="$(sed -n 's/^linted files //p' <<<"$out" | paste -sd, -)"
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

branch_from_then_move_base "$strict_and_follows_sources" "$strict_and_follows_sources" .shellcheckrc=weak
checkout "$merge"
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base" REJECTS=strict
expect 'an edit alone does not check an unchanged script again' 0 weak 'nothing to check with the settings from before it'
[[ ! -s $GH_LOG ]] || fail "a full checkout made these requests: $(<"$GH_LOG")"

branch_from_then_move_base strict strict .shellcheckrc=weak
checkout "$merge" --depth 1
pull=(EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base")
lint EVENT_NAME=merge_group "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'a merge group uses the version of its base' 0 strict,weak
lint EVENT_NAME=merge_group "GITHUB_SHA=$merge" BASE_SHA=
expect 'a merge group without a base stops the check' 2 '' 'the merge_group event has no base commit'

checkout "$head" --depth 1
lint "${pull[@]}"
expect 'a checkout of the pull request head uses the common commit' 0 strict,weak
grep -qF "compare/$base...$head" "$GH_LOG" || fail "the common commit was not asked for: $(<"$GH_LOG")"

also_on_base=(lib.sh=true 'uses-lib.sh=source ./lib.sh' 'uses-user.sh=  . "$here/uses-lib.sh"' 'prints.sh=echo lib.sh' $'mentions.sh=echo "a source" \\\n  lib.sh' 'notes.md=source lib.sh' 'after-notes.sh=source notes.md' old.sh=true
  $'splits.sh=source \\\n  ./lib.sh' 'quotes.sh="source" ./lib.sh' 'quotes-dot.sh="." ./lib.sh' 'alias.sh=link to lib.sh' 'uses-alias.sh=. ./alias.sh')
branch_from_then_move_base "$strict_and_follows_sources" "$strict_and_follows_sources" .shellcheckrc=weak lib.sh=false old.sh=- new.sh=true '.gitattributes=*.sh binary'
checkout "$merge"
pull=(EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base")
all='after-notes.sh alias.sh lib.sh mentions.sh new.sh prints.sh quotes-dot.sh quotes.sh splits.sh tool.sh uses-alias.sh uses-lib.sh uses-user.sh'
affected='alias.sh,lib.sh,new.sh,quotes-dot.sh,quotes.sh,splits.sh,uses-alias.sh,uses-lib.sh,uses-user.sh'
once_each="${affected//[^,]/}"
once_each="strict${once_each//,/,strict}"
lint "${pull[@]}"
expect 'a script that a change can affect is checked with both versions' 0 "$once_each,weak"
[[ $read_files == "$affected,$all" ]] || fail "the runs read these files: $read_files"
lint "${pull[@]}" REJECTS=strict
expect 'a changed script that only the edited settings accept fails' 1 "$once_each"
lint "${pull[@]}" PATHS=.
[[ $read_files == './lib.sh,./new.sh,./quotes-dot.sh,./quotes.sh,./splits.sh,./uses-alias.sh,./uses-lib.sh,./uses-user.sh,'* ]] || fail "searched paths read these files: $read_files"
lint EVENT_NAME=merge_group "GITHUB_SHA=$merge" "BASE_SHA=$base"
[[ $read_files == "$affected,$all" ]] || fail "a merge group read these files: $read_files"
printf 'true\n' >"$temporary_directory/checkout/untracked.sh"
lint "${pull[@]}" FILES='untracked.sh tool.sh'
[[ $read_files == 'untracked.sh,tool.sh untracked.sh' ]] || fail "a list with an untracked script read these files: $read_files"
checkout "$merge" --depth 1
lint "${pull[@]}"
expect 'every script is checked twice when Git cannot read the base commit' 0 strict,weak 'Git cannot compare this checkout'
[[ $read_files == "$all,$all" ]] || fail "a shallow checkout read these files: $read_files"

branch_from_then_move_base strict strict .shellcheckrc=weak lib.sh=false
also_on_base=()
checkout "$merge"
lint EVENT_NAME=pull_request "GITHUB_SHA=$merge" "BASE_SHA=$base"
expect 'every script is checked twice when the old settings do not follow sourced files' 0 strict,weak 'do not set external-sources=true'
[[ $read_files == "${all/ new.sh/ old.sh},${all/ new.sh/ old.sh}" ]] || fail "settings that do not follow sourced files read these files: $read_files"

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
