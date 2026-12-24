#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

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

origin="$work/origin"
git -c init.defaultBranch=main init -q "$origin"
git -C "$origin" config uploadpack.allowFilter true
git -C "$origin" config uploadpack.allowAnySHA1InWant true
for text in base first second; do
  printf '%s\n' "$text" >"$origin/file"
  git -C "$origin" add file
  git -C "$origin" -c user.name=t -c user.email=t@example.invalid commit -qm "$text"
done
base_sha="$(git -C "$origin" rev-parse HEAD~2)"
clone="$work/clone"
git clone -q --filter=blob:none "file://$origin" "$clone"

scan() {
  status=0
  output="$(
    cd -- "$clone" && env PATH="$1" HISTORY_READ="$work/history-read" \
      BASE_SETTINGS="$work/config.toml" BASE_SHA="$base_sha" CONFIG="$work/config.toml" \
      EVENT_NAME=pull_request GITHUB_WORKSPACE="$work" PATH_TO_SCAN="$clone" REDACT=true \
      RUNNER_TEMP="$work" SCAN_MODE=git TIME_LIMIT="${2:-1m}" bash "$action_dir/scan.sh" 2>&1
  )" || status=$?
}

git -C "$clone" remote set-url origin "file://$work/unreachable"
scan "$work/bin:$PATH"
if [[ $status != 2 || $output != *"does not appear to be a git repository"*"did not read the whole history"*"partial clone"*"Fix: run the download-full-history action with full-blobs: 'true'"* ]]; then
  printf 'a partial clone whose remote is gone: want exit 2, the git error and the fix, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi

git -C "$clone" remote set-url origin "file://$origin"
scan "$work/bin:$work/noisy-bin:$PATH"
git -C "$origin" log -p --remerge-diff "$base_sha..HEAD" >"$work/whole-history"
if [[ $status != 0 || $output != *'not our ref'* || $output == *[$'\r\n']'::error::planted'* ]] || ! cmp -s "$work/whole-history" "$work/history-read"; then
  printf 'a git log that succeeds and writes to stderr: want exit 0, that text without a workflow command, and the whole history read, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi

new_origin() {
  origin="$work/$1"
  clone="$work/$1-clone"
  git -c init.defaultBranch=main init -q "$origin"
  git -C "$origin" config uploadpack.allowFilter true
  git -C "$origin" config uploadpack.allowAnySHA1InWant true
  commit_files original 100
  git -C "$origin" branch branch
}
commit_files() {
  local number
  for ((number = 1; number <= $2; number++)); do printf '%s %s\n' "$1" "$number" >"$origin/file$number"; done
  git -C "$origin" add -A
  git -C "$origin" -c user.name=t -c user.email=t@example.invalid commit -qm "$1"
}
merge_with_conflicts() {
  local status=0
  git -C "$origin" -c user.name=t -c user.email=t@example.invalid merge "$1" >/dev/null || status=$?
  [[ $status == 1 ]]
}
expect_whole_history_read() {
  scan "$work/bin:$PATH"
  git -C "$origin" log -p --remerge-diff "$base_sha..branch" >"$work/whole-history"
  if [[ $status != 0 ]] || ! grep -qFx '+resolved-by-hand 100' "$work/history-read" || ! cmp -s "$work/whole-history" "$work/history-read"; then
    printf '%s: want exit 0 and the whole history read, got %s\n%s\n' "$1" "$status" "$output" >&2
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
git clone -q --no-checkout --filter=blob:none "file://$origin" "$clone"
for conflict_input in 'origin/main~1' 'origin/main' 'origin/branch~1'; do
  git -C "$clone" checkout -q --detach "$conflict_input"
done
git -C "$clone" update-ref --no-deref HEAD origin/branch
scan "$work/bin:$PATH" 0.001s
if [[ $status != 124 || $output != *'stopped after 0.001s'*"Fix: run the download-full-history action with full-blobs: 'true'"*'Not a fix: raising the limit'* ]]; then
  printf 'a download that reaches the time limit: want exit 124 and the fix, got %s\n%s\n' "$status" "$output" >&2
  exit 1
fi
expect_whole_history_read 'a partial clone without the files of a resolved merge'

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
echo 'ok: a partial clone is read in whole, or fails with the fix'
