#!/usr/bin/env bash
set -euo pipefail

tools=",${TOOLS_LIST:-},"
needs_standards="false"
needs_uv="false"
needs_golangci="false"
needs_hadolint="false"

if [[ "$tools" == *",biome,"* && "${BIOME_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",ruff,"* && "${RUFF_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",ast-grep,"* && "${AST_GREP_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",golangci,"* && "${GOLANGCI_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",ty,"* && "${TY_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",hadolint,"* && "${HADOLINT_ENABLED:-true}" != "false" ]] ||
  [[ "$tools" == *",yamllint,"* && "${YAMLLINT_ENABLED:-true}" != "false" ]]; then
  needs_standards="true"
fi

py_files="$(git ls-files -- '*.py' '**/*.py' 2>/dev/null || true)"
if [[ -n "$py_files" ]]; then
  if [[ "$tools" == *",ruff,"* && "${RUFF_ENABLED:-true}" != "false" ]] && ! command -v ruff >/dev/null 2>&1; then
    needs_uv="true"
  fi
  if [[ "$tools" == *",vulture,"* && "${VULTURE_ENABLED:-true}" != "false" ]] && ! command -v vulture >/dev/null 2>&1; then
    needs_uv="true"
  fi
  if [[ "$tools" == *",ty,"* && "${TY_ENABLED:-true}" != "false" ]] && ! command -v ty >/dev/null 2>&1; then
    needs_uv="true"
  fi
fi

if [[ "$tools" == *",yamllint,"* && "${YAMLLINT_ENABLED:-true}" != "false" ]] && ! command -v yamllint >/dev/null 2>&1; then
  yaml_files="$(git ls-files -- '*.yml' '*.yaml' '**/*.yml' '**/*.yaml' 2>/dev/null || true)"
  [[ -n "$yaml_files" ]] && needs_uv="true"
fi

if [[ "$tools" == *",tombi,"* && "${TOMBI_ENABLED:-true}" != "false" ]] && ! command -v tombi >/dev/null 2>&1; then
  toml_files="$(git ls-files -- '*.toml' '**/*.toml' 2>/dev/null || true)"
  [[ -n "$toml_files" ]] && needs_uv="true"
fi

if [[ "${RUNNER_OS:-}" == "Linux" && "${RUNNER_ARCH:-}" == "X64" ]]; then
  if [[ "$tools" == *",golangci,"* && "${GOLANGCI_ENABLED:-true}" != "false" ]] && ! command -v golangci-lint >/dev/null 2>&1; then
    go_mods="$(git ls-files -- 'go.mod' '**/go.mod' 2>/dev/null || true)"
    [[ -n "$go_mods" ]] && needs_golangci="true"
  fi
  if [[ "$tools" == *",hadolint,"* && "${HADOLINT_ENABLED:-true}" != "false" ]] && ! command -v hadolint >/dev/null 2>&1; then
    docker_files="$(git ls-files -- '*Dockerfile*' '*.dockerfile' '**/*.dockerfile' 2>/dev/null || true)"
    [[ -n "$docker_files" ]] && needs_hadolint="true"
  fi
fi

{
  echo "needs-standards=${needs_standards}"
  echo "needs-uv=${needs_uv}"
  echo "needs-golangci=${needs_golangci}"
  echo "needs-hadolint=${needs_hadolint}"
} >>"${GITHUB_OUTPUT:?}"
