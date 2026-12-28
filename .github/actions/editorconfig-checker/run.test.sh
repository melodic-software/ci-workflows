#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE BASE_SETTINGS EVENT_NAME EXCLUDE PATHS
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "${temporary_directory:?}"' EXIT
export RUNNER_TEMP="$temporary_directory/runner"
mkdir -- "$RUNNER_TEMP"

default_of() {
  sed -n "/^  $1:\$/,/^    default: /s/^    default: //p" "$action_directory/action.yml"
}

version="$(default_of version)"
runner_arch=X64
[[ "$(uname -m)" != aarch64 ]] || runner_arch=ARM64
release="https://github.com/editorconfig-checker/editorconfig-checker/releases/download/v$version/editorconfig-checker-linux"
env BIN=editorconfig-checker ARCHIVE_MEMBER=editorconfig-checker \
  SHA256="$(default_of sha256)" URL="$release-amd64.tar.gz" \
  SHA256_ARM64="$(sed -n '/^        SHA256_ARM64: /{s///p;q;}' "$action_directory/action.yml")" URL_ARM64="$release-arm64.tar.gz" \
  RUNNER_OS=Linux RUNNER_ARCH="$runner_arch" GITHUB_PATH="$temporary_directory/github-path" \
  bash "$action_directory/../_shared/install-release.sh" >/dev/null

failures=0
fail() {
  printf 'FAIL: %s\n%s\n' "$1" "$output" >&2
  failures=$((failures + 1))
}

new_repository() {
  repository="$(mktemp -d "$temporary_directory/repository.XXXXXX")"
  git -C "$repository" init -q
  printf '{}\n' >"$repository/.editorconfig-checker.json"
  printf 'trailing \n' >"$repository/notes.txt"
}

check() {
  local name="$1" expected_status="$2" text status=0
  shift 2
  git -C "$repository" add -A
  output="$(cd "$repository" && bash "$action_directory/run.sh" 2>&1)" || status=$?
  [[ $status == "$expected_status" ]] || fail "$name: exit $status, want $expected_status"
  for text in "$@"; do
    [[ $output == *"$text"* ]] || fail "$name: the output lacks '$text'"
  done
  printf 'checked: %s\n' "$name"
}

fix='Fix: if a change removed the file or its rules, undo that change. Otherwise add this repository to the component `editorconfig` in distribution/sync-manifest.yml of melodic-software/standards'

new_repository
check 'no .editorconfig' 2 'no .editorconfig at its root, so nothing was checked' "$fix" 'Not a fix: copying the file by hand'
mkdir -- "$repository/nested"
cp -- "$(git -C "$action_directory" rev-parse --show-toplevel)/.editorconfig" "$repository/nested/"
check 'an .editorconfig below the root only' 2 'no .editorconfig at its root'
mv -- "$repository/nested/.editorconfig" "$repository/"
check 'trailing whitespace after the repository gained the shared .editorconfig' 1 'notes.txt' 'trailing whitespace'
printf 'clean\n' >"$repository/notes.txt"
check 'a clean tree under the shared .editorconfig' 0

while IFS= read -r rules; do
  new_repository
  printf '%b' "$rules" >"$repository/.editorconfig"
  check "no rule in '$rules'" 2 'its root .editorconfig sets no rule that editorconfig-checker enforces' "$fix"
done <<'RULES'

root = true\n
root = true\ncharset = utf-8\n
[*]\n
[*]\n# charset = utf-8\n; charset = utf-8\n
[*]\ncharset = unset\nindent_style =\n
[*]\r\ncharset = unset\r\n
[*.cs]\ndotnet_sort_system_directives_first = true\n
[*]\ntrim_trailing_whitespace = unset ; keep it\n
[*]\ntrim_trailing_whitespace = false\nmax_line_length = off\n
[*]\nindent_style = bogus\nindent_size = 4\n
RULES

while IFS='|' read -r finding rules; do
  new_repository
  printf '\tindented and trailing \n' >"$repository/notes.txt"
  printf '%b' "$rules" >"$repository/.editorconfig"
  check "the rule in '$rules'" 1 'notes.txt' "$finding"
done <<'RULES'
trailing whitespace|[*]\ntrim_trailing_whitespace = true\n
trailing whitespace|[*]\r\n  Trim_Trailing_Whitespace=TRUE\r\n
trailing whitespace|[*]\n"trim_trailing_whitespace": "true" # keep it\n
trailing whitespace|\xef\xbb\xbf[*]\ntrim_trailing_whitespace = true\n
wrong character encoding|[*]\ncharset = utf-16le\n
correct end of line character|[*]\nend_of_line = crlf\n
tabs instead of spaces|[*]\nindent_style = space\n
no final newline expected|[*]\ninsert_final_newline = false\n
line too long|[*]\nmax_line_length = 5\n
RULES

if ((failures > 0)); then
  printf '%d check(s) failed.\n' "$failures" >&2
  exit 1
fi
echo 'All EditorConfig checks passed.'
