#!/usr/bin/env bash
set -euo pipefail

adapter="${ADAPTER:-}"
action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
manifest_path="${PROVIDER_CLI_MANIFEST:-${action_dir}/provider-cli-manifest.json}"
cli_root="${FACTORY_PROVIDER_CLI_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/factory-provider-cli}"

append_github_path() {
  local dir="$1"
  if [[ -n "${GITHUB_PATH:-}" ]] &&
    [[ ":${PATH:-}:" != *":${dir}:"* ]] &&
    { [[ ! -f "$GITHUB_PATH" ]] || ! grep -Fqx -- "$dir" "$GITHUB_PATH"; }; then
    printf '%s\n' "$dir" >>"$GITHUB_PATH"
  fi
}

resolved="$(
  MANIFEST_PATH="$manifest_path" ADAPTER_NAME="$adapter" node -e '
    const fs = require("node:fs");
    const manifest = JSON.parse(fs.readFileSync(process.env.MANIFEST_PATH, "utf8"));
    const adapter = process.env.ADAPTER_NAME || "";
    const entry = manifest.providers && manifest.providers[adapter];
    if (!entry) {
      process.stderr.write("Unsupported non-claude adapter: " + adapter + "\n");
      process.exit(1);
    }
    if (entry.installable === false) {
      process.stdout.write("noop\n");
      process.exit(0);
    }
    const hasCred = process.env[entry.credentialEnv] === "true";
    if (!hasCred) {
      process.stderr.write(entry.missingCredentialMessage + "\n");
      process.stdout.write("skip\n");
      process.exit(0);
    }
    const rawVersion = process.env[entry.versionEnv];
    const version = rawVersion && rawVersion.length > 0 ? rawVersion : entry.defaultVersion;
    const semverRe = new RegExp(manifest.semverPattern);
    const valid = (entry.allowLatest && version === "latest") || semverRe.test(version);
    if (!valid) {
      process.stderr.write("Invalid " + entry.versionFlag + ": " + version + "\n");
      process.exit(1);
    }
    process.stdout.write(["install", entry.package, entry.bin, version].join("\t") + "\n");
  '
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

cli_dir="${cli_root}/${adapter}-${version}"
bin_dir="${cli_dir}/node_modules/.bin"

if [[ -x "${bin_dir}/${bin}" ]]; then
  append_github_path "$bin_dir"
  exit 0
fi

mkdir -p "$cli_dir" "${cli_root}/.npm-cache"
npm_config_cache="${cli_root}/.npm-cache" \
  npm install --prefix "$cli_dir" --no-audit --no-fund --ignore-scripts "${pkg}@${version}"

if [[ ! -x "${bin_dir}/${bin}" ]]; then
  echo "Expected provider CLI binary missing after install: ${bin_dir}/${bin}" >&2
  exit 1
fi

append_github_path "$bin_dir"
