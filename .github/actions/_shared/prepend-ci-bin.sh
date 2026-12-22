# shellcheck shell=bash

prepend_ci_bin() {
  local runner_temp="${RUNNER_TEMP:-}" ci_bin
  [[ -n "$runner_temp" ]] || return 0
  if [[ "${RUNNER_OS:-}" == Windows ]] && command -v cygpath >/dev/null 2>&1; then
    runner_temp="$(cygpath -u "$runner_temp")"
  fi
  ci_bin="${runner_temp%/}/ci-workflows/bin"
  if [[ -d "$ci_bin" && ":${PATH:-}:" != *":${ci_bin}:"* ]]; then
    export PATH="${ci_bin}${PATH:+:$PATH}"
  fi
}

prepend_ci_bin
