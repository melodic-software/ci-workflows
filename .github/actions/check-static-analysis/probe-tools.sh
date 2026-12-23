#!/usr/bin/env bash
set -euo pipefail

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
effective="$(
  STATIC_ANALYSIS_TOOL="${STATIC_ANALYSIS_TOOL:-}" \
    STATIC_ANALYSIS_TOOLS="${STATIC_ANALYSIS_TOOLS:-${TOOLS_LIST:-}}" \
    STATIC_ANALYSIS_ENABLED_OSV_SCANNER="${OSV_SCANNER_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_BIOME="${BIOME_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_RUFF="${RUFF_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_KNIP="${KNIP_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_VULTURE="${VULTURE_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_AST_GREP="${AST_GREP_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_GOLANGCI="${GOLANGCI_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_TY="${TY_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_HADOLINT="${HADOLINT_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_YAMLLINT="${YAMLLINT_ENABLED:-true}" \
    STATIC_ANALYSIS_ENABLED_TOMBI="${TOMBI_ENABLED:-true}" \
    OPTIONS_JSON="${OPTIONS_JSON:-}" \
    node "$action_dir/run.mjs" --resolve-active
)"
tools=",${effective},"
needs_standards="false"
needs_uv="false"
needs_go="false"
go_mod_path=""
needs_golangci="false"
needs_hadolint="false"

if [[ "$tools" == *",biome,"* ]] ||
  [[ "$tools" == *",ruff,"* ]] ||
  [[ "$tools" == *",ast-grep,"* ]] ||
  [[ "$tools" == *",golangci,"* ]] ||
  [[ "$tools" == *",ty,"* ]] ||
  [[ "$tools" == *",hadolint,"* ]] ||
  [[ "$tools" == *",yamllint,"* ]]; then
  needs_standards="true"
fi

py_files="$(git ls-files -- '*.py' '**/*.py' 2>/dev/null || true)"
if [[ -n "$py_files" ]]; then
  if [[ "$tools" == *",ruff,"* ]] && ! command -v ruff >/dev/null 2>&1; then
    needs_uv="true"
  fi
  if [[ "$tools" == *",vulture,"* ]] && ! command -v vulture >/dev/null 2>&1; then
    needs_uv="true"
  fi
  if [[ "$tools" == *",ty,"* ]] && ! { command -v ty && command -v uv; } >/dev/null 2>&1; then
    needs_uv="true"
  fi
fi

if [[ "$tools" == *",yamllint,"* ]] && ! command -v yamllint >/dev/null 2>&1; then
  yaml_files="$(git ls-files -- '*.yml' '*.yaml' '**/*.yml' '**/*.yaml' 2>/dev/null || true)"
  [[ -n "$yaml_files" ]] && needs_uv="true"
fi

if [[ "$tools" == *",tombi,"* ]] && ! command -v tombi >/dev/null 2>&1; then
  toml_files="$(git ls-files -- '*.toml' '**/*.toml' 2>/dev/null || true)"
  [[ -n "$toml_files" ]] && needs_uv="true"
fi

if [[ "$tools" == *",golangci,"* ]]; then
  go_mods="$(git ls-files -- 'go.mod' '**/go.mod' 2>/dev/null || true)"
  if [[ -n "$go_mods" ]]; then
    if ! command -v go >/dev/null 2>&1; then
      needs_go="true"
      if printf '%s\n' "$go_mods" | grep -qx 'go.mod'; then
        go_mod_path="go.mod"
      else
        go_mod_path="$(printf '%s\n' "$go_mods" | head -n 1)"
      fi
    fi
    if [[ "${RUNNER_OS:-}" == "Linux" && ("${RUNNER_ARCH:-}" == "X64" || "${RUNNER_ARCH:-}" == "ARM64") ]] &&
      ! command -v golangci-lint >/dev/null 2>&1; then
      needs_golangci="true"
    fi
  fi
fi

if [[ "${RUNNER_OS:-}" == "Linux" && ("${RUNNER_ARCH:-}" == "X64" || "${RUNNER_ARCH:-}" == "ARM64") ]]; then
  if [[ "$tools" == *",hadolint,"* ]] && ! command -v hadolint >/dev/null 2>&1; then
    docker_files="$(git ls-files -- '*Dockerfile*' '*.dockerfile' '**/*.dockerfile' 2>/dev/null || true)"
    [[ -n "$docker_files" ]] && needs_hadolint="true"
  fi
fi

{
  echo "needs-standards=${needs_standards}"
  echo "needs-uv=${needs_uv}"
  echo "needs-go=${needs_go}"
  echo "go-mod-path=${go_mod_path}"
  echo "needs-golangci=${needs_golangci}"
  echo "needs-hadolint=${needs_hadolint}"
  echo "base-ref=${BASE_REF:-}"
} >>"${GITHUB_OUTPUT:?}"
