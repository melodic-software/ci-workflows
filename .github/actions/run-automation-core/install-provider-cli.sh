#!/usr/bin/env bash
set -euo pipefail

provider="${PROVIDER_NAME:-${PROVIDER:-${ADAPTER:-${AUTOMATION_PROVIDER:-}}}}"
action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cli_root="${AUTOMATION_PROVIDER_CLI_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/automation-provider-cli}"

case "$provider" in
  claude | anthropic | claude-code)
    if [[ "${HAS_CLAUDE_CREDENTIAL:-}" != true && "${HAS_AGENT_CREDENTIAL:-}" != true ]]; then
      echo "Claude credential secret is unset; skipping CLI install so invoke-agent-adapter reports auth failure." >&2
      exit 0
    fi
    CLI_VERSION="${CLAUDE_CLI_VERSION:-latest}" INSTALL_DIR="${cli_root}/claude" \
      node "${action_dir}/../install-claude-code/install.cjs"
    ;;
  codex | openai)
    if [[ "${HAS_CODEX_CREDENTIAL:-}" != true ]]; then
      echo "Codex credential secret is unset; skipping CLI check so invoke-agent-adapter reports auth failure." >&2
      exit 0
    fi
    if ! command -v codex >/dev/null 2>&1; then
      echo "::error title=install-provider-cli::codex CLI not found on PATH; pre-install @openai/codex on the runner image." >&2
      exit 1
    fi
    ;;
  gemini | google)
    if [[ "${HAS_GEMINI_CREDENTIAL:-}" != true ]]; then
      echo "Gemini credential secret is unset; skipping CLI check so invoke-agent-adapter reports auth failure." >&2
      exit 0
    fi
    if ! command -v gemini >/dev/null 2>&1; then
      echo "::error title=install-provider-cli::gemini CLI not found on PATH; pre-install @google/gemini-cli on the runner image." >&2
      exit 1
    fi
    gemini_version="$(gemini --version 2>/dev/null || true)"
    if [[ "$gemini_version" =~ ([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
      major="${BASH_REMATCH[1]}"
      minor="${BASH_REMATCH[2]}"
      if ((major == 0 && minor < 30)); then
        echo "::error title=install-provider-cli::gemini CLI version ${major}.${minor}.${BASH_REMATCH[3]} is below the minimum supported 0.30.0." >&2
        exit 1
      fi
    else
      echo "::error title=install-provider-cli::gemini CLI returned an unrecognizable version string; pre-install a supported @google/gemini-cli >= 0.30.0 release." >&2
      exit 1
    fi
    ;;
  *)
    echo "Unsupported provider CLI: $provider" >&2
    exit 1
    ;;
esac
