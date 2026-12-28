#!/usr/bin/env bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT MODE BASE_REF REPO
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

if [[ -z ${REAL_STANDARDS_ROOT:-} ]]; then
  echo "REAL_STANDARDS_ROOT unset: skipped the line cap enforcement cases."
  exit 0
fi

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

cap="$(node -p 'require(process.argv[1]).defaultMaxLines' "$REAL_STANDARDS_ROOT/components/max-file-lines/policy.json")"
repository="$tmp/repository"
file=module.txt
failures=0

write_lines() {
  seq "$1" >"$repository/$file"
}

commit() {
  git -C "$repository" add -A
  git -C "$repository" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m "$1"
}

base_with_lines() {
  rm -rf -- "$repository"
  git -c init.defaultBranch=main init -q "$repository"
  [[ $1 -eq 0 ]] || write_lines "$1"
  commit base
  git -C "$repository" update-ref refs/remotes/origin/main HEAD
}

expect_check() {
  local label="$1" expected_status="$2" status=0 output text
  shift 2
  output="$(env -C "$repository" "STANDARDS_DIR=$REAL_STANDARDS_ROOT" "BASE_REF=${base_ref-main}" \
    bash "$action_directory/run.sh" check 2>&1)" || status=$?
  if [[ $status -ne $expected_status ]]; then
    echo "FAIL: $label: exit $status, want $expected_status ($output)"
    failures=$((failures + 1))
    return
  fi
  for text in "$@"; do
    if [[ "$output" != *"$text"* ]]; then
      echo "FAIL: $label: the output does not contain '$text' ($output)"
      failures=$((failures + 1))
      return
    fi
  done
  echo "ok: $label"
}

base_with_lines 0
write_lines "$((cap + 1))"
commit change
expect_check "a new file over the cap fails and says how to fix it" 1 \
  "$file:$((cap + 1)): max-file-lines-exceeded: " 'Fix: ' 'Not a fix: ' \
  '(enforcing; base: merge base with refs/remotes/origin/main' '1 finding(s)'

base_ref='' expect_check "a run without a base reports the file and passes" 0 \
  "$file:$((cap + 1)): max-file-lines-exceeded: " '(advisory; base: none, so this run only reports)' '1 finding(s)'

base_ref=absent expect_check "a base that was not fetched does not pass as no base" 2 'origin/absent'

git -C "$repository" tag origin/main HEAD
expect_check "a tag named like the base branch does not replace it" 1 "$file:$((cap + 1)): max-file-lines-exceeded: "

base_with_lines "$cap"
write_lines "$((cap + 1))"
commit change
expect_check "a file that crosses the cap fails" 1 "$file:$((cap + 1)): max-file-lines-exceeded: "

base_with_lines "$((cap + 10))"
write_lines "$((cap + 11))"
commit change
expect_check "a file over the cap that grew fails" 1 "$file:$((cap + 1)): max-file-lines-grew: "

write_lines "$((cap + 10))"
printf 'changed\n' >"$repository/other.txt"
sed -i '1s/.*/changed/' "$repository/$file"
commit change
expect_check "a changed file over the cap that keeps its size passes" 0 '(enforcing; ' '0 finding(s)'

write_lines "$((cap + 9))"
commit change
expect_check "a file over the cap that shrank passes" 0 '(enforcing; ' '0 finding(s)'

((failures == 0)) || {
  echo "$failures line cap enforcement case(s) failed"
  exit 1
}
echo "All line cap enforcement cases passed."
