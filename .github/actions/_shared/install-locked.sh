#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

readonly HASH_MISMATCH_STATUS=65

run_checked() {
  local output
  if output="$("$@" 2>&1)"; then return 0; fi
  printf '%s\n' "$output" >&2
  # Why: npm, pip and uv report a changed hash only in their message, not in their exit status.
  case "$output" in
    *EINTEGRITY* | *"DO NOT MATCH THE HASHES"* | *"Hash mismatch"*) exit "$HASH_MISMATCH_STATUS" ;;
    *) exit 1 ;;
  esac
}

install_npm() {
  local lock_dir="$1" prefix="$2"
  command -v npm >/dev/null 2>&1 || return 1
  install -d -m 0755 -- "$prefix"
  cp -- "$lock_dir/package.json" "$lock_dir/package-lock.json" "$prefix/"
  cd "$prefix"
  run_checked npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier
}

install_python() {
  local requirements="$1" venv="$2" bin_dir="$3" binary
  shift 3
  local pinned=(--only-binary=:all: --require-hashes --requirement "$requirements")
  install -d -m 0755 -- "$bin_dir"
  cd "$bin_dir"
  if command -v uv >/dev/null 2>&1; then
    run_checked uv venv --quiet --clear --no-config --no-project --python '>=3.11' "$venv"
    run_checked uv pip install --quiet --no-config --python "$venv/bin/python" "${pinned[@]}"
  else
    run_checked python3 -I -m venv --clear "$venv"
    run_checked "$venv/bin/python" -I -m pip install --quiet --disable-pip-version-check "${pinned[@]}"
  fi
  for binary; do
    ln -sfn -- "$venv/bin/$binary" "$bin_dir/$binary"
  done
}

case "$1" in
  npm) install_npm "${@:2}" ;;
  python) install_python "${@:2}" ;;
  *) exit 2 ;;
esac
