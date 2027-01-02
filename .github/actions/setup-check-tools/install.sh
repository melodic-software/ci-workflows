#!/usr/bin/env bash
set -uo pipefail

part="${1:?}"
: "${RUNNER_TEMP:?}" "${STANDARDS_CHECKOUT:?}"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tools="${RUNNER_TEMP%/}/check-tools"
bin="$tools/python/bin"
missing="$tools/missing-tools"
library="$STANDARDS_CHECKOUT/components/cloud-environment/setup.sh"
room_in_one_problem=150
without_build=" has no pinned build for "
# shellcheck source=../_shared/workflow-command.sh
source "$here/../_shared/workflow-command.sh"

run_clean() {
  local seconds="$1"
  shift
  env -i "PATH=$PATH" "HOME=$tools/home" "TMPDIR=$tools/tmp" "XDG_DATA_HOME=$tools/share" \
    "UV_PYTHON=${UV_PYTHON:-3}" UV_MANAGED_PYTHON=1 GIT_ALLOW_PROTOCOL=https GIT_TERMINAL_PROMPT=0 \
    timeout --kill-after=10 "$seconds" "$@"
}

prepare_check_jsonschema() {
  local create_venv="$here/../check-jsonschema/create-venv.sh" venv="$tools/tmp/check-jsonschema" status=0
  command -v uv >/dev/null &&
    run_clean 120 bash "$create_venv" "$venv" &&
    run_clean 60 env UV_OFFLINE=1 bash "$create_venv" "$venv" || status=1
  rm -rf -- "$venv"
  return "$status"
}

install_tools() {
  local packages installed preflight="$tools/share/gh/extensions/gh-preflight/gh-preflight"
  cd "$tools" || return
  run_clean 240 npm ci --prefix "$STANDARDS_CHECKOUT" --ignore-scripts --no-audit --no-fund >npm.log 2>&1 &
  packages=$!
  run_clean 240 bash "$STANDARDS_CHECKOUT/components/cloud-environment/install-git-hook-tools.sh" "$tools" >install.log 2>&1
  installed=$?
  if ((installed > 1)) || { ((installed == 1)) && [[ ! -s "$missing" ]]; }; then
    printf 'the shared check tools\tthe installer in standards stopped with exit code %s\n' "$installed" >>"$missing"
  fi
  prepare_check_jsonschema >uv.log 2>&1 ||
    printf 'Python and the packages of check-jsonschema\tuv does not find them without a network, so tests that run check-jsonschema fail\n' >>"$missing"
  wait "$packages" ||
    printf 'the packages of standards\tnpm ci failed, so checks that need them cannot run\n' >>"$missing"

  [[ ! -x "$preflight" ]] || ln -sfn "$preflight" "$bin/gh-preflight"
  [[ ! -d "$bin" ]] || printf '%s\n' "$bin" >>"${GITHUB_PATH:?}"
  printf 'AUTOMATION_CHECK_TOOLS_DIR=%s\n' "$tools" >>"${GITHUB_ENV:?}"
}

install_system_packages() {
  run_clean 180 bash "$here/install-system-packages.sh" "$library" "$tools" ||
    echo "::warning::The system packages of the shared checks could not be installed."
}

fetch_history() {
  timeout --kill-after=10 300 bash "$here/fetch-merge-base.sh" ||
    printf 'the history back to the base branch\tgit could not fetch it, so checks of changed files have a wrong base or none\n' >>"$missing"
}

name_author() {
  git config --local "user.$1" >/dev/null || git config --local "user.$1" "$2"
}

install_git_hooks() {
  local repository hooks writable writable_paths=()
  repository="$(git rev-parse --path-format=absolute --git-common-dir)" || {
    printf 'git-hooks\tthe git folder of the checkout was not found\n' >>"$missing"
    return
  }
  name_author name automation
  name_author email automation@localhost
  mkdir -p "$repository/hooks" "$repository/info"
  : >"$tools/git-hooks.log"
  for writable in "$repository/hooks" "$repository/info" "$tools/git-hooks.log" "$missing"; do
    writable_paths+=(--bind "$writable" "$writable")
  done

  # shellcheck source=../install-agent-packages/isolation.sh
  source "$here/../install-agent-packages/isolation.sh"
  isolate 90 "${writable_paths[@]}"
  "${isolated[@]}" env GIT_ALLOW_PROTOCOL=https GIT_TERMINAL_PROMPT=0 \
    bash "$here/install-git-hooks.sh" "$library" "$tools" ||
    printf 'git-hooks\tthe sandbox of lefthook install did not start, or stopped before the end\n' >>"$missing"
  find "$repository/hooks" -mindepth 1 ! -name pre-commit ! -name prepare-commit-msg ! -name commit-msg -delete
  hooks="$(find "$repository/hooks" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort)"
  hooks="${hooks:-none}"
  echo "The agent has these git hooks: ${hooks//$'\n'/, }. The hook pre-push is left out on purpose, because git would run it outside the sandbox of the agent." |
    tee -a "$tools/git-hooks.log"
}

print_logs() {
  local log
  for log; do
    [[ ! -s "$tools/$log" ]] || print_without_commands "$tools/$log"
  done
}

add_problem() {
  jq -Rnc --arg subject "$1" --arg reason "$2" --argjson room "$room_in_one_problem" '
    [inputs | split("\t")[0] | split(":")[0] | split("/")[-1]] as $names
    | reduce $names[] as $name ([];
      if length > 0 and (.[-1] + $name | length) < $room then .[-1] += ", " + $name else . + [$name] end)
    | (if length > 1 then " \($names | length) tools, among them" else "" end) as $total
    | .[]
    | {category: "silent-degradation", silentFailure: true, summary: "The agent ran without\($total): \(.)\($reason)"}
    | if $subject == "" then . else .subject = $subject end
  ' >>"${RUNNER_TEMP%/}/check-tools-harness-problems.jsonl"
}

report_missing() {
  local subject="$1" added tool reason level
  added="$(printf '%s\n' "${@:2}")"
  while IFS=$'\t' read -r tool reason; do
    level=warning
    [[ "$reason" != *"$without_build"* ]] || level=notice
    echo "::$level::$(escape_data "The agent runs without $tool: $reason")"
  done <<<"$added"
  grep -vF -- "$without_build" <<<"$added" | add_problem "$subject" ""
  grep -F -- "$without_build" <<<"$added" | add_problem "" " (no pinned build for $(uname -sm))"
}

logs=()
mkdir -p "$tools/home" "$tools/tmp"
touch "$missing"
mapfile -t known <"$missing"
case "$part" in
  system-packages) install_system_packages ;;
  tools)
    subject="check tools"
    logs=(npm.log install.log setup.log uv.log)
    install_tools
    ;;
  history)
    subject="merge base"
    fetch_history
    ;;
  git-hooks)
    subject="git-hooks"
    logs=(git-hooks.log)
    install_git_hooks
    ;;
  *) exit 2 ;;
esac
mapfile -t -s "${#known[@]}" added <"$missing"
if ((${#added[@]} > 0)); then
  print_logs "${logs[@]}"
  report_missing "$subject" "${added[@]}"
fi
echo "Setting up the $part took $SECONDS s."
