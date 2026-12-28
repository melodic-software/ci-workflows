#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(dirname "${BASH_SOURCE[0]}")"
if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _merged_opts="$(node "$action_dir/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map "base-ref=BASE_REF=${OPT_DEFAULT_BASE_REF:-}")"
  eval "$_merged_opts"
fi
if [[ "${BASE_REF:-}" == refs/heads/* ]]; then
  BASE_REF="${BASE_REF#refs/heads/}"
fi
resolve_tools() {
  STATIC_ANALYSIS_TOOL="${STATIC_ANALYSIS_TOOL:-${TOOLS_LIST:-}}" \
    STATIC_ANALYSIS_TOOLS="${STATIC_ANALYSIS_TOOLS:-}" \
    STATIC_ANALYSIS_ENABLED_OSV_SCANNER="${OSV_SCANNER_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_BIOME="${BIOME_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_RUFF="${RUFF_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_KNIP="${KNIP_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_AST_GREP="${AST_GREP_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_GOLANGCI="${GOLANGCI_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_TY="${TY_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_HADOLINT="${HADOLINT_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_YAMLLINT="${YAMLLINT_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_TOMBI="${TOMBI_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_GDSCRIPT="${GDSCRIPT_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_SQRUFF="${SQRUFF_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_JQ="${JQ_ENABLED:-true}" \
    OPTIONS_JSON="${OPTIONS_JSON:-}" \
    node "$action_dir/run.mjs" "$1"
}
tools=",$(resolve_tools --resolve-active),"
unpinned=",$(resolve_tools --resolve-unpinned),"
installable=""
if [[ "${RUNNER_OS:-}" == "Linux" && ("${RUNNER_ARCH:-}" == "X64" || "${RUNNER_ARCH:-}" == "ARM64") ]]; then
  installable="$unpinned"
fi
needs_standards="false"
needs_uv="false"
needs_go="false"
go_mod_path=""
needs_golangci="false"
needs_hadolint="false"
needs_sqruff="false"

if [[ "$tools" == *",biome,"* ]] ||
  [[ "$tools" == *",ruff,"* ]] ||
  [[ "$tools" == *",ast-grep,"* ]] ||
  [[ "$tools" == *",golangci,"* ]] ||
  [[ "$tools" == *",ty,"* ]] ||
  [[ "$tools" == *",hadolint,"* ]] ||
  [[ "$tools" == *",yamllint,"* ]]; then
  needs_standards="true"
fi

uv_file_patterns=()
if [[ "$unpinned" == *",ruff,"* ]]; then
  uv_file_patterns+=('*.py' '*.pyi' '*.ipynb')
fi
if [[ "$unpinned" == *",ty,"* ]] ||
  { [[ "$tools" == *",ty,"* ]] && ! command -v uv >/dev/null 2>&1; }; then
  uv_file_patterns+=('*.py' '*.pyi')
fi
if [[ "$unpinned" == *",yamllint,"* ]]; then
  uv_file_patterns+=('*.yml' '*.yaml')
fi
if [[ "$unpinned" == *",tombi,"* ]]; then
  uv_file_patterns+=('*.toml')
fi
if [[ "$unpinned" == *",gdscript,"* ]]; then
  uv_file_patterns+=('*.gd')
fi
if ((${#uv_file_patterns[@]} > 0)); then
  uv_files="$(git ls-files -- "${uv_file_patterns[@]}" 2>/dev/null || true)"
  [[ -n "$uv_files" ]] && needs_uv="true"
fi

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
  echo "needs-standards=${needs_standards}"
  echo "needs-uv=${needs_uv}"
  echo "needs-go=${needs_go}"
  echo "go-mod-path=${go_mod_path}"
  echo "needs-golangci=${needs_golangci}"
  echo "needs-hadolint=${needs_hadolint}"
  echo "needs-sqruff=${needs_sqruff}"
  echo "base-ref=${BASE_REF:-}"
} >>"${GITHUB_OUTPUT:?}"
