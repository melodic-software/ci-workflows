#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
install_pwsh="${INSTALL_PWSH:-false}"
install_playwright="${INSTALL_PLAYWRIGHT:-false}"
options_json="${OPTIONS_JSON:-}"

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

# Why: most agents do not need the browser, so a failed or slow download must not stop their run.
if [[ "$install_playwright" == "true" ]] &&
  ! timeout --kill-after=10 "${PLAYWRIGHT_TIME_LIMIT:-240}" bash "$here/stage-playwright.sh"; then
  echo "::warning::Playwright was not installed, so this run has no browser. The lines above show why." >&2
fi
