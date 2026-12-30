#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(dirname "${BASH_SOURCE[0]}")"
resolve_tools() {
  STATIC_ANALYSIS_TOOL="${STATIC_ANALYSIS_TOOL:-${TOOLS_LIST:-}}" \
    STATIC_ANALYSIS_TOOLS="${STATIC_ANALYSIS_TOOLS:-}" \
    OPTIONS_JSON="${OPTIONS_JSON:-}" \
    node "$action_dir/run.mjs" --resolve-probe
}
probe="$(resolve_tools)"
mapfile -t answers <<<"$probe"
tools=",${answers[0]},"
unpinned=",${answers[1]},"
installable=""
if [[ "${RUNNER_OS:-}" == "Linux" && ("${RUNNER_ARCH:-}" == "X64" || "${RUNNER_ARCH:-}" == "ARM64") ]]; then
  installable="$unpinned"
fi
needs_go="false"
go_mod_path=""
needs_golangci="false"
needs_hadolint="false"
needs_sqruff="false"

if [[ "$tools" == *",golangci,"* ]]; then
  go_mods="$(git ls-files -- 'go.mod' '**/go.mod' 2>/dev/null || true)"
  if [[ -n "$go_mods" ]]; then
    if ! command -v go >/dev/null 2>&1; then
      needs_go="true"
      if grep -qx 'go.mod' <<<"$go_mods"; then
        go_mod_path="go.mod"
      else
        go_mod_path="${go_mods%%$'\n'*}"
      fi
    fi
    if [[ "$installable" == *",golangci,"* ]]; then
      needs_golangci="true"
    fi
  fi
fi

if [[ "$installable" == *",hadolint,"* ]]; then
  docker_files="$(git ls-files -- '*Dockerfile*' '*.dockerfile' '**/*.dockerfile' 2>/dev/null || true)"
  [[ -n "$docker_files" ]] && needs_hadolint="true"
fi

if [[ "$installable" == *",sqruff,"* ]]; then
  sql_files="$(git ls-files -- '*.sql' 2>/dev/null || true)"
  [[ -n "$sql_files" ]] && needs_sqruff="true"
fi

{
  printf '%s\n' "${answers[@]:2}"
  echo "needs-go=${needs_go}"
  echo "go-mod-path=${go_mod_path}"
  echo "needs-golangci=${needs_golangci}"
  echo "needs-hadolint=${needs_hadolint}"
  echo "needs-sqruff=${needs_sqruff}"
} >>"${GITHUB_OUTPUT:?}"
