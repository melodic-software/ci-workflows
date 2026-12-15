#!/usr/bin/env bash
set -euo pipefail

provider="${PROVIDER_NAME:-${PROVIDER:-${ADAPTER:-${AUTOMATION_PROVIDER:-}}}}"
action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
manifest_path="${PROVIDER_CLI_MANIFEST:-${action_dir}/provider-cli-manifest.json}"
cli_root="${AUTOMATION_PROVIDER_CLI_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/automation-provider-cli}"

append_github_path() {
  local dir="$1"
  if [[ -n "${GITHUB_PATH:-}" ]] &&
    [[ ":${PATH:-}:" != *":${dir}:"* ]] &&
    { [[ ! -f "$GITHUB_PATH" ]] || ! grep -Fqx -- "$dir" "$GITHUB_PATH"; }; then
    printf '%s\n' "$dir" >>"$GITHUB_PATH"
  fi
}

resolved="$(
  MANIFEST_PATH="$manifest_path" PROVIDER_NAME="$provider" \
    node "${action_dir}/resolve-provider-cli.ts"
)"

IFS=$'\t' read -r action pkg bin version <<<"$resolved"
case "$action" in
  noop | skip)
    exit 0
    ;;
  install) ;;
  *)
    echo "Unexpected provider CLI resolution action: $action" >&2
    exit 1
    ;;
esac

if command -v "$bin" >/dev/null 2>&1; then
  exit 0
fi

cli_dir="${cli_root}/${provider}-${version}"
bin_dir="${cli_dir}/node_modules/.bin"

link_claude_native_binary() {
  if [[ "$pkg" != "@anthropic-ai/claude-code" ]]; then
    return 0
  fi
  local os_name arch_name platform_key native_bin
  os_name="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch_name="$(uname -m)"
  case "$arch_name" in
    x86_64 | amd64) arch_name="x64" ;;
    aarch64 | arm64) arch_name="arm64" ;;
    *) ;;
  esac
  platform_key="${os_name}-${arch_name}"
  native_bin="${cli_dir}/node_modules/@anthropic-ai/claude-code-${platform_key}/claude"
  if [[ -x "$native_bin" ]]; then
    ln -sf "$native_bin" "${bin_dir}/${bin}"
  fi
}

if [[ -x "${bin_dir}/${bin}" ]]; then
  link_claude_native_binary
  if "${bin_dir}/${bin}" --version >/dev/null 2>&1; then
    append_github_path "$bin_dir"
    exit 0
  fi
fi

mkdir -p "$cli_dir" "${cli_root}/.npm-cache"
npm_config_cache="${cli_root}/.npm-cache" \
  npm install --prefix "$cli_dir" --no-audit --no-fund --ignore-scripts "${pkg}@${version}"

link_claude_native_binary

if [[ ! -x "${bin_dir}/${bin}" ]]; then
  echo "Expected provider CLI binary missing after install: ${bin_dir}/${bin}" >&2
  exit 1
fi

if ! "${bin_dir}/${bin}" --version >/dev/null 2>&1; then
  echo "Installed provider CLI failed --version check: ${bin_dir}/${bin}" >&2
  exit 1
fi

append_github_path "$bin_dir"
