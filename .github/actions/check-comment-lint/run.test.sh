#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

commit_in() {
  git -C "$1" add -A
  git -C "$1" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m "$2"
}

standards="$tmp/standards"
engine_folder=components/lefthook/comment-lint
engine="$standards/$engine_folder"
mkdir -p "$engine" "$standards/components/comment-policy"
cat >"$engine/comment-lint-ci.sh" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == --level ]]; then
  printf 'level %s %s\n' "$2" "$3" >>"$LOG"
  if [[ -n ${STUB_POLICY_FILE:-} ]]; then
    git show "$(git merge-base "$3" "$2"):$STUB_POLICY_FILE" | sed -n 's/^comment_lint: //p'
    exit 0
  fi
  printf '%s\n' "$STUB_LEVEL"
  exit "${STUB_LEVEL_STATUS:-0}"
fi
ancestors=no
pid=$PPID
while ((pid > 1)); do
  grep -qaF fetch-token-7c41d9 "/proc/$pid/environ" 2>/dev/null && ancestors=yes
  pid="$(awk '{ print $4 }' "/proc/$pid/stat" 2>/dev/null || echo 1)"
done
printf 'lint %s %s python3=%s token=%s config=%s ancestors=%s\n' "$1" "$2" "$(command -v python3)" "${GIT_TOKEN-unset}" "${GIT_CONFIG_COUNT-unset}" "$ancestors" >>"$LOG"
exit "$STUB_STATUS"
EOF
cat >"$engine/comment-lint.sh" <<'EOF'
#!/bin/sh
printf 'repo mode=%s files=%s python3=%s token=%s\n' "$*" "$(git ls-files | tr '\n' ' ')" "$(command -v python3)" "${GIT_TOKEN-unset}" >>"$LOG"
[ -z "${STUB_SCANNED_COPY:-}" ] || git checkout-index -a --prefix="$STUB_SCANNED_COPY/"
if [ -n "${STUB_POLICY_FILE:-}" ]; then
  grep -qx 'comment_lint: block' "$STUB_POLICY_FILE" || exit 0
  ! grep -q 'narrat' "$STUB_POLICY_FILE" || exit 0
  git cat-file -e :narrated.py 2>/dev/null || exit 0
  git show :narrated.py | sed -n 's/^# narrates.*/narrated.py:1: narration/p' >&2
  exit 1
fi
if [ -n "${STUB_ABOVE_LIMIT:-}" ] && [ "${STANDARDS_COMMENT_LINT_MAX_LINES:-5000}" -ne 0 ]; then
  echo 'code-tidying: comment lint deferred to CI (5001 added line(s) exceeds STANDARDS_COMMENT_LINT_MAX_LINES=5000)' >&2
  exit 0
fi
printf '%b' "${STUB_REPO_OUTPUT:-}" >&2
exit "${STUB_STATUS:-0}"
EOF
printf 'py\r\nyaml\r\n' >"$engine/code-extensions.txt"
printf 'pygments==9.9.9 --hash=sha256:aaaa\n' >"$engine/requirements.txt"
printf 'comment_lint: block\n' >"$standards/components/comment-policy/comment-policy.org.yaml"
git -c init.defaultBranch=main init -q "$standards"
git -C "$standards" config uploadpack.allowAnySHA1InWant true
commit_in "$standards" 'the comment lint'
standards_sha="$(git -C "$standards" rev-parse HEAD)"

origin="$tmp/origin"
git -c init.defaultBranch=main init -q "$origin"
git -C "$origin" config uploadpack.allowAnySHA1InWant true
commit_in "$origin" base
git -C "$origin" checkout -q -b feature
printf 'x = 1\n' >"$origin/app.py"
commit_in "$origin" 'the change'
head_sha="$(git -C "$origin" rev-parse HEAD)"
git -C "$origin" checkout -q main
for i in $(seq 1 120); do
  message="main moves on $i"
  printf 'commit refs/heads/main\ncommitter t <t@example.invalid> now\ndata %d\n%s\n' "${#message}" "$message"
  ((i > 1)) || printf 'from refs/heads/main^0\n'
done | git -C "$origin" fast-import --quiet --date-format=now
[[ "$(git -C "$origin" rev-list --count main)" == 121 && -z "$(git -C "$origin" status --porcelain)" ]] ||
  fail "the fixture: main did not move on by 120 empty commits"

mkdir "$tmp/bin"
cat >"$tmp/bin/python3" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == -I && $2 == -m && $3 == venv ]]; then
  mkdir -p "${!#}/bin"
  printf '#!/usr/bin/env bash\nprintf "venv python3 %%s\\n" "$*" >>"$LOG"\n' >"${!#}/bin/python3"
  chmod +x "${!#}/bin/python3"
  exit 0
fi
if [[ $1 == -I && $2 == -m && $3 == pip && -z ${STUB_NO_HOST_PIP:-} ]]; then
  [[ ${!#} == --version ]] || printf 'host python3 %s\n' "$*" >>"$LOG"
  exit 0
fi
exit 99
EOF
chmod +x "$tmp/bin/python3"

export STANDARDS_URL="file://$standards" LOG="$tmp/log" PATH="$tmp/bin:$PATH" GITHUB_EVENT_NAME=pull_request
job=0
run() {
  job=$((job + 1))
  export RUNNER_TEMP="$tmp/job-$job" GITHUB_STEP_SUMMARY="$tmp/summary-$job"
  mkdir -p "$RUNNER_TEMP"
  export GITHUB_OUTPUT="$RUNNER_TEMP/prepare.out"
  : >"$GITHUB_OUTPUT"
  rm -rf -- "$tmp/workspace"
  if [[ -n ${FULL_CLONE:-} ]]; then
    git clone -q --branch main "file://$origin" "$tmp/workspace"
  else
    git clone -q --depth 1 --branch "${CHECKED_OUT:-main}" "file://$origin" "$tmp/workspace"
  fi
  git -C "$tmp/workspace" config "url.file://$tmp/absent.insteadOf" "$STANDARDS_URL"
  : >"$LOG"
  rc=0
  (
    cd "$tmp/workspace" &&
      env -u FETCH_TOKEN GIT_TOKEN="${FETCH_TOKEN:-}" bash "$action_directory/run.sh" fetch &&
      STANDARDS_DIR="$(bash "$action_directory/../download-standards/checkout.sh")" &&
      export STANDARDS_DIR &&
      env -u FETCH_TOKEN -u GIT_TOKEN bash "$action_directory/run.sh" prepare &&
      if [[ -s $GITHUB_OUTPUT ]]; then
        env -u FETCH_TOKEN -u GIT_TOKEN bash "$action_directory/run.sh" lint
      fi
  ) >"$tmp/out" 2>&1 || rc=$?
}

expect_exit() {
  [[ $rc -eq $1 ]] || fail "$2: exit $rc, want $1 ($(<"$tmp/out"))"
}

run_repo() {
  HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo STUB_LEVEL="${STUB_LEVEL:-block}" run
}

HEAD_SHA='' BASE_REF='' run
expect_exit 0 'no pull request'
grep -q '^::notice::check-comment-lint: no pull request head and base' "$tmp/out" || fail "no pull request: no notice"
[[ ! -s $LOG ]] || fail "no pull request: the lint ran"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=off FETCH_TOKEN=fetch-token-7c41d9 run
expect_exit 0 'off'
[[ "$(<"$LOG")" == "level $head_sha origin/main" ]] || fail "off: the log is '$(<"$LOG")', want only the level read"
[[ ! -e $RUNNER_TEMP/ci-workflows-comment-lint/venv ]] || fail "off: a virtual environment was made"
grep -qF "\`off\`" "$GITHUB_STEP_SUMMARY" || fail "off: the summary does not record the level"
grep -qF "run from melodic-software/standards at [\`$standards_sha\`]" "$GITHUB_STEP_SUMMARY" ||
  fail "off: the summary does not name standards and its commit ($(<"$GITHUB_STEP_SUMMARY"))"
[[ -f $RUNNER_TEMP/ci-workflows-standards/$standards_sha/components/comment-policy/comment-policy.org.yaml ]] ||
  fail "off: the org comment policy was not checked out beside the engine"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block STUB_STATUS=1 FETCH_TOKEN=fetch-token-7c41d9 run
expect_exit 1 'block with a finding'
venv="$RUNNER_TEMP/ci-workflows-comment-lint/venv"
pins="$RUNNER_TEMP/ci-workflows-standards/$standards_sha/$engine_folder/requirements.txt"
install_pins="install --quiet --disable-pip-version-check --only-binary=:all: --require-hashes --requirement"
grep -qxF "host python3 -I -m pip --python $venv/bin/python3 $install_pins $pins" "$LOG" ||
  fail "block: pygments was not installed from the hashed requirements ($(<"$LOG"))"
grep -qxF "lint $head_sha origin/main python3=$venv/bin/python3 token=unset config=unset ancestors=no" "$LOG" ||
  fail "block: the lint ran with the wrong arguments, python3 or credentials ($(<"$LOG"))"
[[ "$(git -C "$tmp/workspace" merge-base origin/main "$head_sha")" == "$(git -C "$origin" merge-base main feature)" ]] ||
  fail "block: the merge base 120 commits behind main was not fetched"

grep -qx 'judged=true' "$GITHUB_OUTPUT" || fail "block with a finding: the step does not say that code was judged"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block STUB_STATUS=0 STUB_NO_HOST_PIP=1 run
expect_exit 0 'a host without pip'
pins="$RUNNER_TEMP/ci-workflows-standards/$standards_sha/$engine_folder/requirements.txt"
[[ "$(grep '^venv python3 ' "$LOG")" == "venv python3 -I -m ensurepip"$'\n'"venv python3 -I -m pip $install_pins $pins" ]] ||
  fail "a host without pip: pygments was not installed by the environment's own pip ($(<"$LOG"))"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block STUB_STATUS=2 run
expect_exit 2 'a broken engine'
grep -q '^judged=' "$GITHUB_OUTPUT" && fail "a broken engine: the step says that code was judged"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=report STUB_STATUS=0 run
expect_exit 0 'report'
grep -q '^lint ' "$LOG" || fail "report: the lint did not run"

HEAD_SHA="$head_sha" BASE_REF=refs/heads/main GITHUB_EVENT_NAME=merge_group STUB_LEVEL=report STUB_STATUS=0 run
expect_exit 0 'merge_group refs/heads/main'
grep -q '^level '"$head_sha"' origin/main$' "$LOG" || fail "merge_group refs/heads/main: wrong level args ($(<"$LOG"))"
grep -q '^lint '"$head_sha"' origin/main ' "$LOG" || fail "merge_group refs/heads/main: wrong lint args ($(<"$LOG"))"

HEAD_SHA="$head_sha" BASE_REF=refs/tags/v1 run
expect_exit 1 'non-branch refs/tags/v1'
grep -qF "base-ref 'refs/tags/v1' is not a branch name" "$tmp/out" || fail "non-branch refs/tags/v1: not named"

HEAD_SHA="$head_sha" BASE_REF=refs/heads/ run
expect_exit 1 'empty refs/heads/'
grep -qF "base-ref 'refs/heads/' is not a branch name" "$tmp/out" || fail "empty refs/heads/: not named"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=loud run
expect_exit 1 'an unknown level'
grep -qF "printed 'loud', not off, report or block" "$tmp/out" || fail "an unknown level: not named"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=off STUB_LEVEL_STATUS=2 run
expect_exit 1 'a failing level read'
grep -qF "comment-lint-ci.sh --level at $standards_sha exited 2" "$tmp/out" || fail "a failing level read: not named ($(<"$tmp/out"))"
grep -q '^lint ' "$LOG" && fail "a failing level read: the lint ran"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block GIT_TOKEN=fetch-token-7c41d9 bash "$action_directory/run.sh" lint >"$tmp/out" 2>&1 && fail "lint with the token: exit 0, want 1"
grep -qF "must run without the fetch token" "$tmp/out" || fail "lint with the token: not named ($(<"$tmp/out"))"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=report STUB_STATUS=0 FULL_CLONE=1 run
expect_exit 0 'a full clone'
[[ "$(git -C "$tmp/workspace" rev-parse --is-shallow-repository)" == false ]] || fail "a full clone: the fetch made it shallow"

HEAD_SHA="$head_sha" BASE_REF=main STANDARDS_REF=nobranch run
expect_exit 1 'a missing standards branch'
grep -qF "has no branch nobranch" "$tmp/out" || fail "a missing standards branch: not named ($(<"$tmp/out"))"

HEAD_SHA="$head_sha" BASE_REF='bad..ref' run
expect_exit 1 'an invalid base ref'
grep -qF "base-ref 'bad..ref' is not a branch name" "$tmp/out" || fail "an invalid base ref: not named"

HEAD_SHA=abc BASE_REF=main run
expect_exit 1 'a short head SHA'
grep -qF "head-sha 'abc' is not a full commit SHA" "$tmp/out" || fail "a short head SHA: not named"

STUB_STATUS=0 run_repo
expect_exit 0 'repo clean'
grep -qxF "repo mode= files=$(git -C "$origin" ls-files | tr '\n' ' ') python3=$RUNNER_TEMP/ci-workflows-comment-lint/venv/bin/python3 token=unset" "$LOG" ||
  fail "repo clean: the engine did not judge every tracked file ($(<"$LOG"))"

STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run_repo
expect_exit 1 'repo findings without ratchet'

STUB_ABOVE_LIMIT=1 STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\n' run_repo
expect_exit 1 'repo above the line limit with a finding'
grep -qxF 'a.py:1: narration' "$tmp/out" || fail "repo above the line limit with a finding: it is not reported ($(<"$tmp/out"))"

STUB_ABOVE_LIMIT=1 STUB_STATUS=0 run_repo
expect_exit 0 'repo above the line limit without a finding'
grep -qx 'judged=true' "$GITHUB_OUTPUT" || fail "repo above the line limit without a finding: the step does not say that code was judged"

for unjudged in \
  'code-tidying: comment lint deferred to CI' \
  'code-tidying: 9 lines exceed STANDARDS_COMMENT_LINT_MAX_LINES=5' \
  'code-tidying: comment_lint loud is unknown; the comment lint did not run' \
  'SKIPPED: pygments (missing)'; do
  for ceiling in '' 5 unlimited; do
    COMMENT_LINT_MAX_FINDINGS="$ceiling" STUB_STATUS=0 STUB_REPO_OUTPUT="$unjudged\n" run_repo
    expect_exit 1 "repo scan, ceiling '$ceiling', that says '$unjudged'"
    grep -qF "did not judge the repository: $unjudged" "$tmp/out" || fail "repo scan, ceiling '$ceiling', that says '$unjudged': the error does not name the cause ($(<"$tmp/out"))"
    grep -q '^judged=' "$GITHUB_OUTPUT" && fail "repo scan, ceiling '$ceiling', that says '$unjudged': the step says that code was judged"
  done
done

COMMENT_LINT_MAX_FINDINGS=2 STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run_repo
expect_exit 0 'repo findings within ratchet'
grep -q 'whole-repo scan found 2 finding(s) (ratchet ceiling: 2)' "$tmp/out" || fail "repo within ratchet: missing notice ($(<"$tmp/out"))"

COMMENT_LINT_MAX_FINDINGS=2 STUB_STATUS=1 STUB_REPO_OUTPUT='sub folder/a.py:1: narration\na:b.py:2: narration\nb.py:3: narration\nNot a fix: a reworded comment.\n' run_repo
expect_exit 1 'findings in paths with a space and a colon'
grep -q 'found 3 finding(s)' "$tmp/out" || fail "findings in paths with a space and a colon: not all counted ($(<"$tmp/out"))"

for engine_result in 'block 1' 'report 0'; do
  COMMENT_LINT_MAX_FINDINGS=unlimited STUB_LEVEL="${engine_result% *}" STUB_STATUS="${engine_result#* }" STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run_repo
  expect_exit 0 "repo without a ceiling, level and status $engine_result"
  grep -qxF 'a.py:1: narration' "$tmp/out" || fail "repo without a ceiling, level and status $engine_result: the findings are not listed ($(<"$tmp/out"))"
  grep -q '^::notice::.*found 2 finding(s)\. .*To block new ones, set checks\.runChecks\.commentLintMaxFindings in automation\.json to 2\.$' "$tmp/out" ||
    fail "repo without a ceiling, level and status $engine_result: the notice does not say how to block ($(<"$tmp/out"))"
done

COMMENT_LINT_MAX_FINDINGS=unlimited STUB_STATUS=1 STUB_REPO_OUTPUT='ModuleNotFoundError: No module named pygments\n' run_repo
expect_exit 1 'repo scanner crash without a ceiling'

for name in ignored dropped windows; do
  printf 'x = 1\n' >"$origin/$name.py"
done
printf '\377\376x\0 \0=\0 \0001\0\n\0' >"$origin/encoded.py"
printf 'ignored.py\n' >"$origin/.gitignore"
printf '%s\n' 'dropped.py export-ignore' 'encoded.py working-tree-encoding=UTF-16LE-BOM' 'windows.py eol=crlf' >"$origin/.gitattributes"
git -C "$origin" add --force ignored.py
commit_in "$origin" 'files that an archive or a checkout leaves out or converts'
STUB_STATUS=0 STUB_SCANNED_COPY="$tmp/scanned" run_repo
expect_exit 0 'repo with ignored or converted files'
for name in ignored dropped windows encoded; do
  printf 'x = 1\n' | cmp -s - "$tmp/scanned/$name.py" || fail "repo with $name.py: the engine did not read its committed text"
  grep -q "^repo .*files=.*\b$name\.py " "$LOG" || fail "repo with $name.py: the engine did not list it ($(<"$LOG"))"
done
git -C "$origin" reset -q --hard HEAD~1

COMMENT_LINT_MAX_FINDINGS=1 STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run_repo
expect_exit 1 'repo findings above ratchet'
grep -q "found 2 finding(s), above this repository's ceiling of 1\." "$tmp/out" || fail "repo above ratchet: missing error ($(<"$tmp/out"))"
grep -qx 'judged=true' "$GITHUB_OUTPUT" || fail "repo above ratchet: the step does not say that code was judged"
grep -q 'not only those a change just added.*Fix: delete listed comments.*is not a fix' "$tmp/out" ||
  fail "repo above ratchet: the error does not say whose the findings are, the fix and what is not one ($(<"$tmp/out"))"

COMMENT_LINT_MAX_FINDINGS=5 STUB_STATUS=2 STUB_REPO_OUTPUT='comment-lint-ci: usage error\n' run_repo
expect_exit 1 'repo scanner exit 2 with ratchet'
grep -q 'refusing to treat a scanner failure as clean' "$tmp/out" || fail "repo exit 2: missing fail-closed error ($(<"$tmp/out"))"
grep -q '^judged=' "$GITHUB_OUTPUT" && fail "repo exit 2: the step says that code was judged"

COMMENT_LINT_MAX_FINDINGS=5 STUB_STATUS=1 STUB_REPO_OUTPUT='ModuleNotFoundError: No module named pygments\n' run_repo
expect_exit 1 'repo scanner crash with 0 findings and ratchet'
grep -q 'refusing to treat a scanner failure as clean' "$tmp/out" || fail "repo crash 0 findings: missing fail-closed error ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=bogus run
expect_exit 1 'invalid scope'
grep -q "scope 'bogus' must be diff or repo" "$tmp/out" || fail "invalid scope: not named"

COMMENT_LINT_MAX_FINDINGS=-1 run_repo
expect_exit 1 'invalid max-findings'
grep -q "max-findings '-1' must be a non-negative integer or unlimited" "$tmp/out" || fail "invalid max-findings: not named"

export STUB_POLICY_FILE=docs/conventions/comment-policy.yaml
git -C "$origin" checkout -q -b governed main
mkdir -p "$origin/${STUB_POLICY_FILE%/*}"
printf 'comment_lint: block\n' >"$origin/$STUB_POLICY_FILE"
commit_in "$origin" 'the policy of the base'
for loosened in 'comment_lint: off' $'comment_lint: block\ncomment_lint_allow:\n  - narrates' $'comment_lint: block\ncomment_lint_exclude:\n  - narrated.py'; do
  git -C "$origin" checkout -q -B loosening governed
  printf '%s\n' "$loosened" >"$origin/$STUB_POLICY_FILE"
  printf '# narrates the assignment\nx = 1\n' >"$origin/narrated.py"
  commit_in "$origin" 'loosen the policy'
  loosening_sha="$(git -C "$origin" rev-parse HEAD)"
  for base in governed refs/heads/governed; do
    HEAD_SHA="$loosening_sha" BASE_REF="$base" CHECKED_OUT=loosening COMMENT_LINT_SCOPE=repo FETCH_TOKEN=fetch-token-7c41d9 run
    expect_exit 1 "repo scope, base $base, a change that sets '$loosened'"
    grep -qx 'narrated.py:1: narration' "$tmp/out" || fail "repo scope, base $base, a change that sets '$loosened': its file was not judged ($(<"$tmp/out"))"
  done
  HEAD_SHA='' BASE_REF='' CHECKED_OUT=loosening GITHUB_EVENT_NAME=schedule COMMENT_LINT_SCOPE=repo run
  expect_exit 0 "repo scope on a schedule at a commit that sets '$loosened'"
  grep -qx 'level HEAD HEAD' "$LOG" || fail "repo scope on a schedule: the level was not read at HEAD ($(<"$LOG"))"
done

git -C "$origin" checkout -q -B behind governed
printf 'y = 1\n' >"$origin/other.py"
commit_in "$origin" 'a change that is behind its base'
behind_sha="$(git -C "$origin" rev-parse HEAD)"
git -C "$origin" checkout -q governed
printf 'comment_lint: block\ncomment_lint_exclude:\n  - narrated.py\n' >"$origin/$STUB_POLICY_FILE"
printf '# narrates the assignment\nx = 1\n' >"$origin/narrated.py"
commit_in "$origin" 'the base gains a file and its exclude entry'
git -C "$origin" checkout -q -B merged governed
git -C "$origin" -c user.name=t -c user.email=t@example.invalid merge -q --no-edit behind
HEAD_SHA="$behind_sha" BASE_REF=governed CHECKED_OUT=merged COMMENT_LINT_SCOPE=repo FETCH_TOKEN=fetch-token-7c41d9 run
expect_exit 0 'repo scope, a change that is behind a base with a new exclude entry'
git -C "$origin" checkout -q main
unset STUB_POLICY_FILE

change_adding() {
  git -C "$origin" checkout -q --detach main
  printf 'content\n' >"$origin/$1"
  commit_in "$origin" "add $1"
  git -C "$origin" rev-parse HEAD
  git -C "$origin" checkout -q main
}

run_on_change_adding() {
  head_sha="$(change_adding "$1")"
  HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block STUB_STATUS=1 run
}

run_on_change_adding notes.md
expect_exit 0 'a Markdown-only change'
[[ ! -s $GITHUB_OUTPUT && ! -s $LOG ]] || fail "a Markdown-only change: the lint was prepared ($(<"$LOG"))"
grep -qF 'no changed file is of a type' "$GITHUB_STEP_SUMMARY" || fail "a Markdown-only change: the summary does not say why"

for judged in app.py settings.YAML run-me; do
  run_on_change_adding "$judged"
  grep -q "^lint $head_sha " "$LOG" || fail "a change adding $judged: the lint did not run ($(<"$tmp/out"))"
done

fetch_log="$tmp/fetches"
cat >"$tmp/bin/git" <<SH
#!/usr/bin/env bash
[[ " \$* " != *' fetch '* ]] || printf '%s\n' "\$*" >>"$fetch_log"
exec "$(command -v git)" "\$@"
SH
chmod +x "$tmp/bin/git"

fetch_in_workspace() {
  : >"$fetch_log"
  rc=0
  HEAD_SHA="$1" BASE_REF=main timeout 60 env -C "$tmp/workspace" bash "$action_directory/run.sh" fetch >"$tmp/out" 2>&1 || rc=$?
  mapfile -t fetches <"$fetch_log"
}

shallow_workspace() {
  rm -rf -- "$tmp/workspace"
  git clone -q --depth 1 --branch main "file://$origin" "$tmp/workspace"
}

feature_sha="$(git -C "$origin" rev-parse feature)"
shallow_workspace
fetch_in_workspace "$feature_sha"
[[ $rc -eq 0 && ${#fetches[@]} -ge 4 ]] || fail "a merge base 120 commits down: exit $rc after ${#fetches[@]} fetches, want 0 after two rounds or more ($(<"$tmp/out"))"
for fetch in "${fetches[@]}"; do
  [[ $fetch != *"$feature_sha"*refs/heads/main* ]] || fail "the change and its base were asked for in one fetch: $fetch"
done
fetch_in_workspace "$feature_sha"
[[ $rc -eq 0 && ${#fetches[@]} -eq 0 ]] || fail "a merge base that is present: exit $rc after ${#fetches[@]} fetches, want 0 after none"

git -C "$origin" checkout -q --orphan unrelated
commit_in "$origin" 'no common commit'
unrelated_sha="$(git -C "$origin" rev-parse HEAD)"
git -C "$origin" checkout -q main
shallow_workspace
git -C "$tmp/workspace" fetch -q --depth 1 origin "$feature_sha:refs/remotes/pull/1/merge"
fetch_in_workspace "$unrelated_sha"
expect_exit 1 'unrelated histories'
grep -q 'share no commit.*Fix: recreate the branch from main.*Not a fix: ' "$tmp/out" ||
  fail "unrelated histories: the error does not say why and how to fix it ($(<"$tmp/out"))"
rm -- "$tmp/bin/git"

for file in comment-lint-ci.sh comment-lint.sh code-extensions.txt requirements.txt; do
  git -C "$standards" rm -q "$engine_folder/$file"
  commit_in "$standards" "drop $file"
  run_on_change_adding app.py
  [[ $rc -eq 1 && ! -s $LOG ]] || fail "standards without $file: exit $rc, want 1 before the lint runs ($(<"$tmp/out"))"
  grep -qF "has no $engine_folder/$file, which this check runs. Fix: restore that file in melodic-software/standards." "$tmp/out" ||
    fail "standards without $file: the error does not name the file and the fix ($(<"$tmp/out"))"
  git -C "$standards" reset -q --hard HEAD~1
done

if ((failures > 0)); then
  printf '%d check(s) failed\n' "$failures"
  exit 1
fi
echo "all checks passed"
