#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/shell-files.sh
source "${BASH_SOURCE[0]%/*}/../_shared/shell-files.sh"

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
browsers_dir="${PLAYWRIGHT_BROWSERS_DIR:-/opt/playwright-browsers}"

until [[ -f "$root/vendor/playwright/package.json" || "$root" == / ]]; do root="$(dirname -- "$root")"; done
playwright_package="$root/vendor/playwright"
pw_version="$(jq -er '.dependencies.playwright' "$playwright_package/package.json")"
tool_dir="$browsers_dir/playwright-v$pw_version"
launcher="$tool_dir/bin/playwright"

if [[ ! -x "$launcher-cli" ]]; then
  sudo install -d -m 0755 -- "$browsers_dir"
  sudo chown "$(id -u):$(id -g)" -- "$browsers_dir"
  install -d -m 0755 -- "$tool_dir/bin"
  cp "$playwright_package/package.json" "$playwright_package/package-lock.json" "$tool_dir/"
  (
    cd "$tool_dir" &&
      npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier \
        --registry=https://registry.npmjs.org/ \
        --allow-git=none --allow-remote=none --allow-file=none --allow-directory=none >/dev/null
  )
  node_bin="$(command -v node)"
  playwright_cli="$tool_dir/node_modules/.bin/playwright"
  PLAYWRIGHT_BROWSERS_PATH="$browsers_dir" "$node_bin" "$playwright_cli" install --only-shell chromium
  browsers=()
  collect_paths "setup-agent-runner: find could not search $browsers_dir for the browser; its error is above." \
    browsers find "$browsers_dir" -type f -name chrome-headless-shell -print0
  if [[ ${#browsers[@]} -eq 0 ]] || ! libraries="$(ldd "${browsers[@]}")" || [[ "$libraries" == *"not found"* ]]; then
    sudo timeout --kill-after=10 180 "$node_bin" "$playwright_cli" install-deps chromium-headless-shell
  fi
  cat >"$launcher" <<EOF
#!/usr/bin/env bash
export PLAYWRIGHT_BROWSERS_PATH='$browsers_dir' NODE_PATH='$tool_dir/node_modules'
exec '$node_bin' '$playwright_cli' "\$@"
EOF
  echo '{ "browser": { "browserName": "chromium" } }' >"$tool_dir/cli.config.json"
  cat >"$launcher-cli" <<EOF
#!/usr/bin/env bash
export PLAYWRIGHT_MCP_CONFIG='$tool_dir/cli.config.json'
exec '$launcher' cli "\$@"
EOF
  chmod 0755 "$launcher" "$launcher-cli"
  chmod -R a+rX -- "$browsers_dir"
fi

printf '%s\n' "$tool_dir/bin" >>"${GITHUB_PATH:-/dev/null}"
printf 'PLAYWRIGHT_BROWSERS_PATH=%s\n' "$browsers_dir" >>"${GITHUB_ENV:-/dev/null}"
