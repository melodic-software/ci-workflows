#!/usr/bin/env bash
set -euo pipefail

adapter="${ADAPTER:-}"
codex_version="${CODEX_CLI_VERSION:-0.174.0}"
gemini_version="${GEMINI_CLI_VERSION:-0.72.0}"
has_openai_key="${HAS_OPENAI_KEY:-false}"
has_gemini_key="${HAS_GEMINI_KEY:-false}"

semver_re='^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$'
cli_dir="${RUNNER_TEMP:-/tmp}/factory-provider-cli"

case "$adapter" in
  codex)
    if [[ "$has_openai_key" != "true" ]]; then
      echo "OPENAI_API_KEY secret is unset for adapter=codex; skipping CLI install so invoke-agent-adapter reports lane-class=auth." >&2
      exit 0
    fi
    if ! command -v codex >/dev/null 2>&1; then
      if [[ ! "$codex_version" =~ $semver_re ]]; then
        echo "Invalid codex-cli-version: $codex_version" >&2
        exit 1
      fi
      mkdir -p "$cli_dir"
      npm install --prefix "$cli_dir" --no-audit --no-fund --ignore-scripts "@openai/codex@${codex_version}"
      if [[ -n "${GITHUB_PATH:-}" ]]; then
        echo "$cli_dir/node_modules/.bin" >>"$GITHUB_PATH"
      fi
    fi
    ;;
  gemini)
    if [[ "$has_gemini_key" != "true" ]]; then
      echo "GEMINI_API_KEY secret is unset for adapter=gemini; skipping CLI install so invoke-agent-adapter reports lane-class=auth." >&2
      exit 0
    fi
    if ! command -v gemini >/dev/null 2>&1; then
      if [[ ! "$gemini_version" =~ $semver_re ]]; then
        echo "Invalid gemini-cli-version: $gemini_version" >&2
        exit 1
      fi
      mkdir -p "$cli_dir"
      npm install --prefix "$cli_dir" --no-audit --no-fund --ignore-scripts "@google/gemini-cli@${gemini_version}"
      if [[ -n "${GITHUB_PATH:-}" ]]; then
        echo "$cli_dir/node_modules/.bin" >>"$GITHUB_PATH"
      fi
    fi
    ;;
  custom-command) ;;
  *)
    echo "Unsupported non-claude adapter: $adapter" >&2
    exit 1
    ;;
esac
