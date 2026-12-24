#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
export RUNNER_TEMP="$temporary_directory/runner"
mkdir -- "$RUNNER_TEMP"

runner_arch=X64
[[ "$(uname -m)" == x86_64 ]] || runner_arch=ARM64
GITHUB_PATH="$temporary_directory/path" RUNNER_OS=Linux RUNNER_ARCH="$runner_arch" \
  node "$action_dir/../publish-verified-commit/install-gitleaks.mjs"
export PATH="$RUNNER_TEMP/ci-workflows/bin:$PATH"

export GIT_AUTHOR_NAME='CI Test' GIT_AUTHOR_EMAIL=ci-test@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
export GIT_CONFIG_GLOBAL=/dev/null

origin="$temporary_directory/origin"
git -c init.defaultBranch=main init -q "$origin"
git -C "$origin" config uploadpack.allowAnySHA1InWant true
printf '[extend]\nuseDefault = true\n' >"$origin/.gitleaks.toml"
git -C "$origin" add .
git -C "$origin" commit -qm base
base_sha="$(git -C "$origin" rev-parse HEAD)"

commit_settings() {
  printf '%s\n' "$1" >"$origin/settings.txt"
  git -C "$origin" add settings.txt
  git -C "$origin" commit -qm "$2"
}

check() {
  local name="$1" expected="$2" workspace="$temporary_directory/workspace" status=0
  rm -rf -- "$workspace"
  git clone -q "file://$origin" "$workspace"
  git -C "$workspace" checkout -q --detach "$base_sha"
  git -C "$workspace" merge -q --no-ff --no-edit origin/main
  output="$(
    cd -- "$workspace"
    env -u GH_TOKEN EVENT_NAME=pull_request BASE_SHA="${3:-$base_sha}" HEAD_SHA="$(git rev-parse HEAD^2)" \
      GITHUB_SHA="$(git rev-parse HEAD)" \
      CONFIG=.gitleaks.toml GITHUB_WORKSPACE="$workspace" REDACT=true TIME_LIMIT=60s \
      bash "$action_dir/scan-pull-request.sh" 2>&1
  )" || status=$?
  if [[ "$status" != "$expected" ]]; then
    printf '%s: expected exit %s, got %s\n%s\n' "$name" "$expected" "$status" "$output" >&2
    exit 1
  fi
  if [[ -e "$workspace/.git/ci-workflows-pull-request-commits" ]]; then
    echo "$name: the downloaded commits were left behind" >&2
    exit 1
  fi
  echo "ok: $name"
}

check_whole_history() {
  local name="$1" status=0
  output="$(
    cd -- "$origin"
    env EVENT_NAME=schedule CONFIG=.gitleaks.toml GITHUB_WORKSPACE="$origin" PATH_TO_SCAN=. SCAN_MODE=git \
      REDACT=true TIME_LIMIT=60s bash "$action_dir/scan.sh" 2>&1
  )" || status=$?
  if [[ "$status" != 1 ]]; then
    printf '%s: expected exit 1, got %s\n%s\n' "$name" "$status" "$output" >&2
    exit 1
  fi
  echo "ok: $name"
}

expect_output() {
  [[ "$output" == *"$1"* ]] || {
    printf 'missing from the output: %s\n%s\n' "$1" "$output" >&2
    exit 1
  }
}

secret="ghp_$(openssl rand -hex 18)"
commit_settings "token = $secret" 'add a secret'
leaking_sha="$(git -C "$origin" rev-parse HEAD)"
commit_settings 'token = from-the-environment' 'remove the secret'

check 'a secret that a later commit removes fails' 1
expect_output "file=settings.txt,line=1::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."
expect_output 'title=Secret in a commit::'
if [[ "$output" == *"$secret"* ]]; then
  echo 'the output shows the secret' >&2
  exit 1
fi

check 'commits already in the base branch are not scanned' 0 "$leaking_sha"
check 'commits that cannot be downloaded fail' 2 "$(printf '0%.0s' {1..39})1"
expect_output 'title=Commits not scanned::'

printf '%s\n' "$leaking_sha:settings.txt:github-pat:1" >"$origin/.gitleaksignore"
git -C "$origin" add .gitleaksignore
git -C "$origin" commit -qm 'name the false alarm'
check 'a finding named in .gitleaksignore passes' 0

git -C "$origin" checkout -q --detach "$base_sha"
commit_settings 'token = from-the-other-branch' 'change the settings on another branch'
other_sha="$(git -C "$origin" rev-parse HEAD)"
git -C "$origin" checkout -q main
git -C "$origin" reset -q --hard "$base_sha"
commit_settings 'token = from-this-branch' 'change the settings on this branch'
git -C "$origin" merge -q "$other_sha" >/dev/null || true
commit_settings "token = $secret" 'resolve the conflict with a secret'
leaking_sha="$(git -C "$origin" rev-parse HEAD)"
commit_settings 'token = from-the-environment' 'remove the secret'
check 'a secret that a merge commit adds and a later commit removes fails' 1
expect_output "file=settings.txt,line=1::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."
check_whole_history 'a scheduled scan finds a secret that a merge commit adds'
expect_output "file=settings.txt,line=1::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."

git -C "$origin" reset -q --hard "$base_sha"
git -C "$origin" checkout -q -b leaking
commit_settings "token = $secret" 'add a secret on a branch'
git -C "$origin" checkout -q main
git -C "$origin" merge -q --no-ff --no-edit leaking
leaking_sha="$(git -C "$origin" rev-parse HEAD)"
LOG_OPTS='--first-parent HEAD' check_whole_history 'a first-parent scan finds a secret that a merged branch brings'
expect_output "file=settings.txt,line=1::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."

git -C "$origin" reset -q --hard "$base_sha"
for branch in first second; do
  git -C "$origin" checkout -q -b "$branch" "$base_sha"
  printf '%s\n' "$branch" >"$origin/$branch.txt"
  git -C "$origin" add .
  git -C "$origin" commit -qm "$branch"
done
git -C "$origin" checkout -q main
commit_settings 'token = from-this-branch' 'change the settings on this branch'
git -C "$origin" merge -q --no-commit first second >/dev/null
mkdir -- "$origin/b"
printf 'line 1\ntoken = %s\n' "$secret" >"$origin/b/settings.txt"
git -C "$origin" add .
git -C "$origin" commit -qm 'merge two branches and add a secret'
leaking_sha="$(git -C "$origin" rev-parse HEAD)"
git -C "$origin" rev-parse -q --verify HEAD^3 >/dev/null
git -C "$origin" rm -q b/settings.txt
git -C "$origin" commit -qm 'remove the secret'
check 'a secret that a merge of three branches adds and a later commit removes fails' 1
expect_output "file=b/settings.txt,line=2::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."
check_whole_history 'a scheduled scan finds a secret that a merge of three branches adds'
expect_output "file=b/settings.txt,line=2::Secret detected by Gitleaks (rule: github-pat) in commit $leaking_sha."

git -C "$origin" reset -q --hard "$base_sha"
printf 'title = "changed"\n' >>"$origin/.gitleaks.toml"
git -C "$origin" add .gitleaks.toml
commit_settings "token = $secret" 'add a secret and change the rules'
leaking_sha="$(git -C "$origin" rev-parse HEAD)"
check 'a finding under the base rules is named too' 1
expect_output 'Checking with the settings from before this change'
expect_output "in commit $leaking_sha."

git -C "$origin" reset -q --hard "$base_sha"
commit_settings 'token = from-the-environment' 'read the token from the environment'
check 'a branch rewritten without the secret passes' 0
