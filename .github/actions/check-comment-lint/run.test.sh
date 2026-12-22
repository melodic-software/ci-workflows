#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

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

lint="$tmp/lint"
mkdir -p "$lint/plugins/code-tidying/git-hooks" "$lint/plugins/other"
cat >"$lint/plugins/code-tidying/git-hooks/comment-lint-ci.sh" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == --level ]]; then
  printf 'level %s %s\n' "$2" "$3" >>"$LOG"
  printf '%s\n' "$STUB_LEVEL"
  exit "${STUB_LEVEL_STATUS:-0}"
fi
if [[ $1 == --repo ]]; then
  printf 'repo %s python3=%s token=%s\n' "$2" "$(command -v python3)" "${GIT_TOKEN-unset}" >>"$LOG"
  if [[ -n ${STUB_REPO_OUTPUT:-} ]]; then
    printf '%b' "$STUB_REPO_OUTPUT" >&2
  fi
  exit "${STUB_STATUS:-0}"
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
printf 'not needed\n' >"$lint/plugins/other/file.txt"
mkdir -p "$lint/.github"
pygments_pin=$'pygments==9.9.9 \\\n    --hash=sha256:aaaa \\\n    --hash=sha256:bbbb'
printf 'iniconfig==1.0 \\\n    --hash=sha256:cccc\n%s\npytest==1.0 \\\n    --hash=sha256:dddd\n' "$pygments_pin" >"$lint/.github/requirements-ci.txt"
git -c init.defaultBranch=main init -q "$lint"
git -C "$lint" config uploadpack.allowAnySHA1InWant true
git -C "$lint" config uploadpack.allowFilter true
commit_in "$lint" 'the comment lint'
lint_sha="$(git -C "$lint" rev-parse HEAD)"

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
  commit_in "$origin" "main moves on $i"
done

mkdir "$tmp/bin"
cat >"$tmp/bin/python3" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == -I && $2 == -m && $3 == venv ]]; then
  mkdir -p "$4/bin"
  printf '#!/usr/bin/env bash\nprintf "pip %%s\\n" "$*" >>"$LOG"\n' >"$4/bin/python3"
  chmod +x "$4/bin/python3"
  exit 0
fi
exit 99
EOF
chmod +x "$tmp/bin/python3"

export COMMENT_LINT_URL="file://$lint" LOG="$tmp/log" PATH="$tmp/bin:$PATH" GITHUB_EVENT_NAME=pull_request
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
    git clone -q --depth 1 --branch main "file://$origin" "$tmp/workspace"
  fi
  : >"$LOG"
  rc=0
  (
    cd "$tmp/workspace" &&
      env -u FETCH_TOKEN GIT_TOKEN="${FETCH_TOKEN:-}" bash "$action_directory/run.sh" fetch &&
      env -u FETCH_TOKEN -u GIT_TOKEN bash "$action_directory/run.sh" prepare &&
      if [[ -s $GITHUB_OUTPUT ]]; then
        LINT_SHA="$(sed -n 's/^lint-sha=//p' "$GITHUB_OUTPUT")" env -u FETCH_TOKEN -u GIT_TOKEN bash "$action_directory/run.sh" lint
      fi
  ) >"$tmp/out" 2>&1 || rc=$?
}

HEAD_SHA='' BASE_REF='' run
[[ $rc -eq 0 ]] || fail "no pull request: exit $rc, want 0"
grep -q '^::notice::check-comment-lint: no pull request head and base' "$tmp/out" || fail "no pull request: no notice"
[[ ! -s $LOG ]] || fail "no pull request: the lint ran"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=off FETCH_TOKEN=fetch-token-7c41d9 run
[[ $rc -eq 0 ]] || fail "off: exit $rc, want 0 ($(<"$tmp/out"))"
[[ "$(<"$LOG")" == "level $head_sha origin/main" ]] || fail "off: the log is '$(<"$LOG")', want only the level read"
[[ ! -e $RUNNER_TEMP/ci-workflows-comment-lint/venv ]] || fail "off: a virtual environment was made"
grep -qF "\`off\`" "$GITHUB_STEP_SUMMARY" || fail "off: the summary does not record the level"
grep -qF "\`$lint_sha\`" "$GITHUB_STEP_SUMMARY" || fail "off: the summary does not record the lint commit"
[[ ! -e $RUNNER_TEMP/ci-workflows-comment-lint/$lint_sha/plugins/other/file.txt ]] || fail "off: files outside plugins/code-tidying were checked out"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block STUB_STATUS=1 FETCH_TOKEN=fetch-token-7c41d9 run
[[ $rc -eq 1 ]] || fail "block with a finding: exit $rc, want 1 ($(<"$tmp/out"))"
venv="$RUNNER_TEMP/ci-workflows-comment-lint/venv"
pins="$RUNNER_TEMP/ci-workflows-comment-lint/pygments-$lint_sha.txt"
grep -qF "pip -I -m pip install --quiet --disable-pip-version-check --only-binary=:all: --require-hashes --requirement $pins" "$LOG" ||
  fail "block: pygments was not installed from the hashed requirements ($(<"$LOG"))"
[[ "$(<"$pins")" == "$pygments_pin" ]] || fail "block: the pins are '$(<"$pins")', want the lint commit's pygments entry alone"
grep -qxF "lint $head_sha origin/main python3=$venv/bin/python3 token=unset config=unset ancestors=no" "$LOG" ||
  fail "block: the lint ran with the wrong arguments, python3 or credentials ($(<"$LOG"))"
[[ "$(git -C "$tmp/workspace" merge-base origin/main "$head_sha")" == "$(git -C "$origin" merge-base main feature)" ]] ||
  fail "block: the merge base 120 commits behind main was not fetched"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=report STUB_STATUS=0 run
[[ $rc -eq 0 ]] || fail "report: exit $rc, want 0 ($(<"$tmp/out"))"
grep -q '^lint ' "$LOG" || fail "report: the lint did not run"

HEAD_SHA="$head_sha" BASE_REF=refs/heads/main GITHUB_EVENT_NAME=merge_group STUB_LEVEL=report STUB_STATUS=0 run
[[ $rc -eq 0 ]] || fail "merge_group refs/heads/main: exit $rc, want 0 ($(<"$tmp/out"))"
grep -q '^level '"$head_sha"' origin/main$' "$LOG" || fail "merge_group refs/heads/main: wrong level args ($(<"$LOG"))"
grep -q '^lint '"$head_sha"' origin/main ' "$LOG" || fail "merge_group refs/heads/main: wrong lint args ($(<"$LOG"))"

HEAD_SHA="$head_sha" BASE_REF=refs/tags/v1 run
[[ $rc -eq 1 ]] || fail "non-branch refs/tags/v1: exit $rc, want 1"
grep -qF "base-ref 'refs/tags/v1' is not a branch name" "$tmp/out" || fail "non-branch refs/tags/v1: not named"

HEAD_SHA="$head_sha" BASE_REF=refs/heads/ run
[[ $rc -eq 1 ]] || fail "empty refs/heads/: exit $rc, want 1"
grep -qF "base-ref 'refs/heads/' is not a branch name" "$tmp/out" || fail "empty refs/heads/: not named"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=loud run
[[ $rc -eq 1 ]] || fail "an unknown level: exit $rc, want 1"
grep -qF "printed 'loud', not off, report or block" "$tmp/out" || fail "an unknown level: not named"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=off STUB_LEVEL_STATUS=2 run
[[ $rc -eq 1 ]] || fail "a failing level read: exit $rc, want 1"
grep -qF "comment-lint-ci.sh --level at $lint_sha exited 2" "$tmp/out" || fail "a failing level read: not named ($(<"$tmp/out"))"
grep -q '^lint ' "$LOG" && fail "a failing level read: the lint ran"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=block GIT_TOKEN=fetch-token-7c41d9 bash "$action_directory/run.sh" lint >"$tmp/out" 2>&1 && fail "lint with the token: exit 0, want 1"
grep -qF "must run without the fetch token" "$tmp/out" || fail "lint with the token: not named ($(<"$tmp/out"))"

HEAD_SHA="$head_sha" BASE_REF=main STUB_LEVEL=report STUB_STATUS=0 FULL_CLONE=1 run
[[ $rc -eq 0 ]] || fail "a full clone: exit $rc, want 0 ($(<"$tmp/out"))"
[[ "$(git -C "$tmp/workspace" rev-parse --is-shallow-repository)" == false ]] || fail "a full clone: the fetch made it shallow"

HEAD_SHA="$head_sha" BASE_REF=main COMMENT_LINT_REF=nobranch run
[[ $rc -eq 1 ]] || fail "a missing lint branch: exit $rc, want 1"
grep -qF "has no branch nobranch" "$tmp/out" || fail "a missing lint branch: not named ($(<"$tmp/out"))"

HEAD_SHA="$head_sha" BASE_REF='bad..ref' run
[[ $rc -eq 1 ]] || fail "an invalid base ref: exit $rc, want 1"
grep -qF "base-ref 'bad..ref' is not a branch name" "$tmp/out" || fail "an invalid base ref: not named"

HEAD_SHA=abc BASE_REF=main run
[[ $rc -eq 1 ]] || fail "a short head SHA: exit $rc, want 1"
grep -qF "head-sha 'abc' is not a full commit SHA" "$tmp/out" || fail "a short head SHA: not named"

export HEAD_SHA="$head_sha" BASE_REF=main RUNNER_TEMP="$tmp/job-configured"
export GITHUB_OUTPUT="$RUNNER_TEMP/prepare.out" GITHUB_STEP_SUMMARY="$tmp/summary-configured"
mkdir -p "$RUNNER_TEMP"
rm -rf -- "$tmp/workspace"
git clone -q --branch main "file://$origin" "$tmp/workspace"
git -C "$tmp/workspace" fetch -q origin "$HEAD_SHA"
git -C "$tmp/workspace" config "url.file://$tmp/absent.insteadOf" "$COMMENT_LINT_URL"
rc=0
(cd "$tmp/workspace" && STUB_LEVEL=report bash "$action_directory/run.sh" prepare) >"$tmp/out" 2>&1 || rc=$?
[[ $rc -eq 0 && "$(<"$GITHUB_OUTPUT")" == "lint-sha=$lint_sha" ]] ||
  fail "the working folder's git configuration was used: exit $rc ($(<"$tmp/out"))"

if ((failures > 0)); then
  printf '%d check(s) failed\n' "$failures"
  exit 1
fi

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo STUB_LEVEL=block STUB_STATUS=0 STUB_REPO_OUTPUT='' run
[[ $rc -eq 0 ]] || fail "repo clean: exit $rc, want 0 ($(<"$tmp/out"))"
grep -q '^repo HEAD ' "$LOG" || fail "repo clean: repo scan did not run ($(<"$LOG"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo STUB_LEVEL=block STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run
[[ $rc -eq 1 ]] || fail "repo findings without ratchet: exit $rc, want 1 ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo COMMENT_LINT_MAX_FINDINGS=2 STUB_LEVEL=block STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run
[[ $rc -eq 0 ]] || fail "repo findings within ratchet: exit $rc, want 0 ($(<"$tmp/out"))"
grep -q 'whole-repo scan found 2 finding(s) (ratchet ceiling: 2)' "$tmp/out" || fail "repo within ratchet: missing notice ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo COMMENT_LINT_MAX_FINDINGS=1 STUB_LEVEL=block STUB_STATUS=1 STUB_REPO_OUTPUT='a.py:1: narration\nb.py:2: narration\n' run
[[ $rc -eq 1 ]] || fail "repo findings above ratchet: exit $rc, want 1 ($(<"$tmp/out"))"
grep -q 'exceeding ratchet ceiling 1' "$tmp/out" || fail "repo above ratchet: missing error ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo COMMENT_LINT_MAX_FINDINGS=5 STUB_LEVEL=block STUB_STATUS=2 STUB_REPO_OUTPUT='comment-lint-ci: usage error\n' run
[[ $rc -eq 1 ]] || fail "repo scanner exit 2 with ratchet: exit $rc, want 1 ($(<"$tmp/out"))"
grep -q 'refusing to treat a scanner failure as clean' "$tmp/out" || fail "repo exit 2: missing fail-closed error ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo COMMENT_LINT_MAX_FINDINGS=5 STUB_LEVEL=block STUB_STATUS=1 STUB_REPO_OUTPUT='ModuleNotFoundError: No module named pygments\n' run
[[ $rc -eq 1 ]] || fail "repo scanner crash with 0 findings and ratchet: exit $rc, want 1 ($(<"$tmp/out"))"
grep -q 'refusing to treat a scanner failure as clean' "$tmp/out" || fail "repo crash 0 findings: missing fail-closed error ($(<"$tmp/out"))"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=bogus run
[[ $rc -eq 1 ]] || fail "invalid scope: exit $rc, want 1"
grep -q "scope 'bogus' must be diff or repo" "$tmp/out" || fail "invalid scope: not named"

HEAD_SHA='' BASE_REF='' COMMENT_LINT_SCOPE=repo COMMENT_LINT_MAX_FINDINGS=-1 run
[[ $rc -eq 1 ]] || fail "invalid max-findings: exit $rc, want 1"
grep -q "max-findings '-1' must be a non-negative integer" "$tmp/out" || fail "invalid max-findings: not named"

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

mkdir "$lint/plugins/code-tidying/scripts"
printf 'py\r\nyaml\r\n' >"$lint/plugins/code-tidying/scripts/code-extensions.txt"
commit_in "$lint" 'list the judged extensions'

run_on_change_adding notes.md
[[ $rc -eq 0 ]] || fail "a Markdown-only change: exit $rc, want 0 ($(<"$tmp/out"))"
[[ ! -s $GITHUB_OUTPUT && ! -s $LOG ]] || fail "a Markdown-only change: the lint was prepared ($(<"$LOG"))"
grep -qF 'no changed file is of a type' "$GITHUB_STEP_SUMMARY" || fail "a Markdown-only change: the summary does not say why"

for judged in app.py settings.YAML run-me; do
  run_on_change_adding "$judged"
  grep -q "^lint $head_sha " "$LOG" || fail "a change adding $judged: the lint did not run ($(<"$tmp/out"))"
done

git -C "$lint" mv plugins/code-tidying/scripts/code-extensions.txt plugins/code-tidying/git-hooks/code-extensions.txt
commit_in "$lint" 'keep the list beside the entry point'
run_on_change_adding notes.md
[[ $rc -eq 0 && ! -s $LOG ]] || fail "a list beside the entry point: exit $rc ($(<"$tmp/out"))"

git -C "$lint" rm -q plugins/code-tidying/git-hooks/code-extensions.txt
commit_in "$lint" 'drop the list'
run_on_change_adding notes.md
grep -q "^lint $head_sha " "$LOG" || fail "no list of judged extensions: the lint did not run ($(<"$tmp/out"))"

if ((failures > 0)); then
  printf '%d check(s) failed\n' "$failures"
  exit 1
fi
echo "all checks passed"
