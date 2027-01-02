#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.abbrev GIT_CONFIG_VALUE_0=no

mkdir -- "$work/bin" "$work/noisy-bin"
cat >"$work/bin/gitleaks" <<'FAKE'
#!/usr/bin/env bash
while (($#)); do
  case "$1" in
    --log-opts=*) read -ra range <<<"${1#--log-opts=}" ;;
    --report-path) printf '{"version":"2.1.0","runs":[{"results":[]}]}\n' >"$2" ;;
  esac
  shift
done
errors="$(git -C "$PATH_TO_SCAN" log -p "${range[@]}" 2>&1 >"$HISTORY_READ")"
[[ -z "$errors" ]] || : >"$HISTORY_READ"
exit 0
FAKE
cat >"$work/noisy-bin/git" <<FAKE
#!/usr/bin/env bash
[[ "\$*" != *' log '* ]] || printf 'fatal: git upload-pack: not our ref\\r::error::planted\\n' >&2
exec "$(command -v git)" "\$@"
FAKE
chmod +x -- "$work/bin/gitleaks" "$work/noisy-bin/git"
: >"$work/config.toml"

init_origin() {
  origin="$1"
  git -c init.defaultBranch=main init -q "$origin"
  git -C "$origin" config uploadpack.allowFilter true
  git -C "$origin" config uploadpack.allowAnySHA1InWant true
}

init_origin "$work/origin"
for text in base first second; do
  printf '%s\n' "$text" >"$origin/file"
  git -C "$origin" add file
  git -C "$origin" commit -qm "$text"
done
base_sha="$(git -C "$origin" rev-parse HEAD~2)"
clone="$work/clone"
git clone -q --filter=blob:none "file://$origin" "$clone"

scan() {
  status=0
  output="$(
    cd -- "$clone" && env PATH="$1" HISTORY_READ="$work/history-read" \
      BASE_SETTINGS="$work/config.toml" BASE_SHA="$base_sha" CONFIG="$work/config.toml" \
      EVENT_NAME="${event:-pull_request}" GITHUB_WORKSPACE="$work" PATH_TO_SCAN="$clone" REDACT=true \
      RUNNER_TEMP="$work" SCAN_MODE=git TIME_LIMIT="${2:-1m}" bash "$action_dir/scan.sh" 2>&1
  )" || status=$?
}

git -C "$clone" remote set-url origin "file://$work/unreachable"
scan "$work/bin:$work/noisy-bin:$PATH"
if [[ $status != 2 || $output == *[$'\r\n']'::error::planted'* || $output != *"not our ref"*"does not appear to be a git repository"*"did not read the whole history"*"partial clone"*"Fix: run the download-full-history action with full-blobs: 'true'"* ]]; then
  printf 'a partial clone whose remote is gone: want exit 2, the git error without a workflow command, and the fix, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi

git -C "$clone" remote set-url origin "file://$origin"
scan "$work/bin:$work/noisy-bin:$PATH"
git -C "$origin" log -p --remerge-diff "$base_sha..HEAD" >"$work/whole-history"
if [[ $status != 0 || $output == *'not our ref'* ]] || ! cmp -s "$work/whole-history" "$work/history-read"; then
  printf 'a git log that succeeds and writes to stderr: want exit 0 without that text, and the whole history read, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi

new_origin() {
  init_origin "$work/$1"
  clone="$work/$1-clone"
  commit_files original 100
  git -C "$origin" branch branch
}
commit_files() {
  local number
  for ((number = 1; number <= $2; number++)); do printf '%s %s\n' "$1" "$number" >"$origin/file$number"; done
  git -C "$origin" add -A
  git -C "$origin" commit -qm "$1"
}
merge_with_conflicts() {
  local status=0
  git -C "$origin" merge "$1" >/dev/null || status=$?
  [[ $status == 1 ]]
}
print_first_differences() {
  printf 'The first lines that differ, < in the origin and > in what was read:\n' >&2
  diff -- "$work/whole-history" "$work/history-read" | head -n 40 >&2 || true
}
expect_whole_history_read() {
  scan "$work/bin:$PATH"
  git -C "$origin" log -p --remerge-diff "$base_sha..branch" | sed '/^remerge CONFLICT/d' >"$work/whole-history"
  if ! grep -qFx '+resolved-by-hand 100' "$work/whole-history"; then
    printf '%s: the history of the origin has no resolved conflict, so this case proves nothing\n' "$1" >&2
    exit 1
  fi
  if [[ $status != 0 ]] || ! cmp -s "$work/whole-history" "$work/history-read"; then
    printf '%s: want exit 0 and the whole history read, got %s\n%s\n' "$1" "$status" "$output" >&2
    print_first_differences
    exit 1
  fi
}

new_origin resolved-merge
commit_files theirs 100
git -C "$origin" checkout -q branch
commit_files ours 100
merge_with_conflicts main
commit_files resolved-by-hand 100
base_sha="$(git -C "$origin" rev-parse main)"
clone_without_merge_result() {
  local conflict_input
  rm -rf -- "$clone"
  git clone -q --no-checkout --filter=blob:none "file://$origin" "$clone"
  for conflict_input in 'origin/main~1' 'origin/main' 'origin/branch~1'; do
    git -C "$clone" checkout -q --detach "$conflict_input"
  done
  git -C "$clone" update-ref --no-deref HEAD origin/branch
}
clone_without_merge_result
scan "$work/bin:$PATH" 0.001s
if [[ $status != 124 || $output != *'stopped after 0.001s'*"Fix: run the download-full-history action with full-blobs: 'true'"*'Not a fix: raising the limit'* ]]; then
  printf 'a download that reaches the time limit: want exit 124 and the fix, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi
expect_whole_history_read 'a partial clone without the files of a resolved merge'

expect_every_branch_read() {
  scan "$work/bin:$PATH"
  git -C "$origin" log -p --remerge-diff --all | sed '/^remerge CONFLICT/d' | sort >"$work/whole-history"
  sort -o "$work/history-read" "$work/history-read"
  if [[ $status != 0 ]] || ! cmp -s "$work/whole-history" "$work/history-read"; then
    printf '%s: want exit 0 and every branch read, got %s\n%s\n' "$1" "$status" "$output" >&2
    print_first_differences
    exit 1
  fi
}
for log_opts in '' '--all --diff-filter=ACMRT'; do
  clone_without_merge_result
  LOG_OPTS="$log_opts" event=schedule expect_every_branch_read "a scan of a partial clone with log-opts '$log_opts'"
done
(cd -- "$clone" && FULL_BLOBS=true bash "$action_dir/../download-full-history/deepen.sh") >/dev/null 2>&1
git -C "$clone" remote set-url origin "file://$work/unreachable"
event=schedule expect_every_branch_read 'a scheduled scan after download-full-history with full-blobs'

new_origin crossed-merges
commit_files theirs 50
git -C "$origin" checkout -q branch
commit_files ours 50
merge_with_conflicts main
commit_files ours-resolved 50
git -C "$origin" checkout -q main
merge_with_conflicts branch~1
commit_files theirs-resolved 50
commit_files theirs-later 100
git -C "$origin" checkout -q branch
commit_files ours-later 100
merge_with_conflicts main
commit_files resolved-by-hand 100
commit_files original 50
base_sha="$(git -C "$origin" rev-parse main)"
git clone -q --branch branch --filter=blob:none "file://$origin" "$clone"
expect_whole_history_read 'a partial clone with a merge that has two merge bases'

new_origin three-branch-merge
base_sha="$(git -C "$origin" rev-parse main)"
for branch in second third; do
  git -C "$origin" checkout -q -b "$branch" main
  printf 'from %s\n' "$branch" >"$origin/$branch"
  git -C "$origin" add -A
  git -C "$origin" commit -qm "$branch"
done
git -C "$origin" checkout -q branch
printf 'original 1\nfrom branch\n' >"$origin/file1"
git -C "$origin" commit -qam branch
git -C "$origin" merge -q --no-commit second third >/dev/null
printf 'added first\noriginal 1\nfrom branch\n-- added last\n++ added last\n' >"$origin/file1"
printf 'added file\n' >"$origin/a \"quoted\" name"
git -C "$origin" add -A
git -C "$origin" commit -qm merge
git clone -q --no-checkout --branch branch --filter=blob:none "file://$origin" "$clone"
scan "$work/bin:$PATH"
wanted='diff --git "a/a \"quoted\" name" "b/a \"quoted\" name"
new file mode 100644
--- /dev/null
+++ "b/a \"quoted\" name"
@@ -0,0 +1,1 @@
+added file
diff --git a/file1 b/file1
--- a/file1
+++ b/file1
@@ -0,0 +1,1 @@
+added first
@@ -0,0 +4,2 @@
+-- added last
+++ added last'
if [[ $status != 0 || "$(<"$work/history-read")" != *"$wanted" || "$(grep -c '^+from ' "$work/history-read")" != 3 ]]; then
  printf 'a partial clone with a merge of three branches: want exit 0, each line of a branch once and, at the end:\n%s\ngot %s\n%s\n' "$wanted" "$status" "$output" >&2
  cat -- "$work/history-read" >&2
  exit 1
fi
printf 'later\n' >"$origin/later"
git -C "$origin" add -A
git -C "$origin" commit -qm later
git -C "$clone" fetch -q origin branch
LOG_OPTS='-1 FETCH_HEAD' scan "$work/bin:$PATH"
if [[ $status != 0 ]] || ! git -C "$origin" log -p -1 | cmp -s - "$work/history-read"; then
  printf 'log-opts that select one commit after a merge of three branches: want exit 0 and only that commit read, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi
LOG_OPTS='-1 --skip=1 --diff-filter=AM FETCH_HEAD' scan "$work/bin:$PATH"
if [[ $status != 0 || "$(<"$work/history-read")" != *"$wanted" ]]; then
  printf 'log-opts that select a merge of three branches by --skip: want exit 0 and that merge read, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi

printf 'commit large\nMerge: first second third\n' >"$work/large-commit"
{
  cat -- "$work/large-commit"
  printf 'diff --cc large\n@@@@ -0,0 -0,0 -0,0 +1,40000 @@@@\n'
  seq -f '+++line %.0f of a file with lines as wide as in a usual lock file' 40000
} >"$work/large-merge"
{
  cat -- "$work/large-commit"
  printf 'diff --git a/large b/large\n@@ -0,0 +1,40000 @@\n'
  seq -f '+line %.0f of a file with lines as wide as in a usual lock file' 40000
} >"$work/wanted"
status=0
timeout 10 awk -f "$action_dir/combined-diff.awk" "$work/large-merge" >"$work/converted" || status=$?
if ((status != 0)) || ! cmp -- "$work/wanted" "$work/converted"; then
  printf 'a merge of three branches that adds 40000 lines: want every line within 10 seconds, got exit %s\n' "$status" >&2
  exit 1
fi
echo 'ok: a partial clone is read in whole, or fails with the fix'
