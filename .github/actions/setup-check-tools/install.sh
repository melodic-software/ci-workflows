#!/usr/bin/env bash
set -uo pipefail

part="${1:?}"
: "${RUNNER_TEMP:?}" "${STANDARDS_CHECKOUT:?}"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tools="${RUNNER_TEMP%/}/check-tools"
bin="$tools/python/bin"
missing="$tools/missing-tools"

run_clean() {
  local seconds="$1"
  shift
  env -i "PATH=$PATH" "HOME=$tools/home" "TMPDIR=$tools/tmp" "XDG_DATA_HOME=$tools/share" \
    "UV_PYTHON=${UV_PYTHON:-3}" UV_MANAGED_PYTHON=1 GIT_ALLOW_PROTOCOL=https GIT_TERMINAL_PROMPT=0 \
    timeout --kill-after=10 "$seconds" "$@"
}

install_tools() {
  local packages installed preflight="$tools/share/gh/extensions/gh-preflight/gh-preflight"
  mkdir -p "$tools/home" "$tools/tmp"
  cd "$tools" || return
  run_clean 240 npm ci --prefix "$STANDARDS_CHECKOUT" --ignore-scripts --no-audit --no-fund >npm.log 2>&1 &
  packages=$!
  run_clean 240 bash "$STANDARDS_CHECKOUT/components/cloud-environment/install-git-hook-tools.sh" "$tools" >install.log 2>&1
  installed=$?
  [[ -e "$missing" ]] ||
    printf 'the shared check tools\tthe installer in standards stopped with exit code %s\n' "$installed" >"$missing"
  run_clean 120 bash "$here/install-unlisted-tools.sh" "$STANDARDS_CHECKOUT" "$tools" >unlisted.log 2>&1
  wait "$packages" ||
    printf 'the packages of standards\tnpm ci failed, so checks that need them cannot run\n' >>"$missing"

  [[ ! -x "$preflight" ]] || ln -sfn "$preflight" "$bin/gh-preflight"
  [[ ! -d "$bin" ]] || printf '%s\n' "$bin" >>"${GITHUB_PATH:?}"
  printf 'AUTOMATION_CHECK_TOOLS_DIR=%s\n' "$tools" >>"${GITHUB_ENV:?}"
}

install_git_hooks() {
  : >"$missing"
  run_clean 90 bash "$here/install-git-hooks.sh" "$STANDARDS_CHECKOUT/components/cloud-environment/setup.sh" "$tools" ||
    printf 'git-hooks\tlefthook install stopped before the end\n' >>"$missing"
}

report_missing() {
  local tool reason
  while IFS=$'\t' read -r tool reason; do
    echo "::warning::The agent runs without $tool: $reason"
    jq -nc --arg tool "$tool" --arg reason "$reason" \
      '{category: "silent-degradation", tool: $tool, silentFailure: true, summary: "The agent ran without \($tool): \($reason)"}' \
      >>"${RUNNER_TEMP%/}/check-tools-harness-problems.jsonl"
  done <"$missing"
}

case "$part" in
  tools) install_tools ;;
  git-hooks) install_git_hooks ;;
  *) exit 2 ;;
esac
if [[ -s "$missing" ]]; then
  cat "$tools"/*.log
  report_missing
fi
echo "Setting up the $part took $SECONDS s."
