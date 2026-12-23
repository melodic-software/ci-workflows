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

cli_dir="${cli_root}/${provider}-${version}"
bin_dir="${cli_dir}/node_modules/.bin"

if [[ "$bin" == claude ]]; then
  CLI_VERSION="$version" INSTALL_DIR="$cli_dir" \
    node "${action_dir}/../install-claude-code/install.cjs"
  exit 0
fi

if [[ -x "${bin_dir}/${bin}" ]]; then
  if "${bin_dir}/${bin}" --version 2>/dev/null; then
    append_github_path "$bin_dir"
    exit 0
  fi
fi

mkdir -p "$cli_dir" "${cli_root}/.npm-cache"
npm_config_cache="${cli_root}/.npm-cache" \
  npm install --prefix "$cli_dir" --no-audit --no-fund --ignore-scripts "${pkg}@${version}"

if [[ ! -x "${bin_dir}/${bin}" ]]; then
  echo "Expected provider CLI binary missing after install: ${bin_dir}/${bin}" >&2
  exit 1
fi

if ! "${bin_dir}/${bin}" --version 2>/dev/null; then
  echo "Installed provider CLI failed --version check: ${bin_dir}/${bin}" >&2
  exit 1
fi

append_github_path "$bin_dir"
