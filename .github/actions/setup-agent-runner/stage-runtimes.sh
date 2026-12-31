#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
install_pwsh="${INSTALL_PWSH:-false}"
install_playwright="${INSTALL_PLAYWRIGHT:-false}"
options_json="${OPTIONS_JSON:-}"
browsers_dir="${PLAYWRIGHT_BROWSERS_DIR:-/opt/playwright-browsers}"

pwsh_version="7.5.13"
pwsh_sha256_x64="e9256bfc6ac98fcbec97270e8a986577a7346a587837cc80d30595eef3c2546b"
pwsh_sha256_arm64="6a556353ccfb0a414b80322334eac29a540a398537d3cf8dcc3ecec9cd8abd66"

if [[ -n "$options_json" && "$options_json" != "{}" ]] && command -v jq >/dev/null 2>&1; then
  if [[ "$install_pwsh" != "true" ]]; then
    install_pwsh="$(jq -r '(.["install-pwsh"] // false) | tostring' <<<"$options_json" 2>/dev/null || echo false)"
  fi
  if [[ "$install_playwright" != "true" ]]; then
    install_playwright="$(jq -r '(.["install-playwright"] // false) | tostring' <<<"$options_json" 2>/dev/null || echo false)"
  fi
fi

if [[ "${RUNNER_OS:-Linux}" != "Linux" ]] || [[ "$install_pwsh" != "true" && "$install_playwright" != "true" ]]; then
  exit 0
fi

if [[ "$install_pwsh" == "true" ]] && ! command -v pwsh >/dev/null 2>&1; then
  arch="$(uname -m)"
  case "$arch" in
    x86_64)
      pwsh_arch="x64"
      pwsh_sha256="$pwsh_sha256_x64"
      ;;
    aarch64 | arm64)
      pwsh_arch="arm64"
      pwsh_sha256="$pwsh_sha256_arm64"
      ;;
    *)
      echo "::error::Unsupported Linux architecture for PowerShell bootstrap: $arch" >&2
      exit 1
      ;;
  esac
  work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/stage-pwsh.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' EXIT
  curl --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 180 --retry 5 --retry-all-errors \
    --output "$work/pwsh.tar.gz" \
    "https://github.com/PowerShell/PowerShell/releases/download/v${pwsh_version}/powershell-${pwsh_version}-linux-${pwsh_arch}.tar.gz"
  printf '%s  %s\n' "$pwsh_sha256" "$work/pwsh.tar.gz" | sha256sum --check --strict -
  sudo mkdir -p /opt/microsoft/powershell/7
  sudo tar -xzf "$work/pwsh.tar.gz" -C /opt/microsoft/powershell/7
  sudo chmod +x /opt/microsoft/powershell/7/pwsh
  sudo ln -sf /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh
  rm -rf -- "$work"
  trap - EXIT
fi

if [[ "$install_playwright" == "true" ]]; then
  root="$here"
  until [[ -f "$root/vendor/playwright/package.json" || "$root" == / ]]; do root="$(dirname -- "$root")"; done
  playwright_package="$root/vendor/playwright"
  pw_version="$(jq -r '.dependencies.playwright // ""' "$playwright_package/package.json")"
  [[ -n "$pw_version" ]] || {
    echo "::error::Missing pinned playwright version in $playwright_package/package.json" >&2
    exit 1
  }
  tool_dir="$browsers_dir/playwright-v$pw_version"
  launcher="$tool_dir/bin/playwright"
  if [[ ! -x "$launcher" ]]; then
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
    playwright_cli="$tool_dir/node_modules/playwright/cli.js"
    PLAYWRIGHT_BROWSERS_PATH="$browsers_dir" "$node_bin" "$playwright_cli" install --only-shell chromium
    missing_libraries="$(find "$browsers_dir" -type f -name chrome-headless-shell -exec ldd {} + | grep 'not found' || true)"
    if [[ -n "$missing_libraries" ]]; then
      sudo "$node_bin" "$playwright_cli" install-deps chromium-headless-shell
    fi
    cat >"$launcher" <<EOF
#!/usr/bin/env bash
export PLAYWRIGHT_BROWSERS_PATH='$browsers_dir' NODE_PATH='$tool_dir/node_modules'
exec '$node_bin' '$playwright_cli' "\$@"
EOF
    chmod 0755 "$launcher"
    chmod -R a+rX -- "$browsers_dir"
  fi
  if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "$tool_dir/bin" >>"$GITHUB_PATH"
  fi
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf 'PLAYWRIGHT_BROWSERS_PATH=%s\n' "$browsers_dir" >>"$GITHUB_ENV"
  fi
fi
