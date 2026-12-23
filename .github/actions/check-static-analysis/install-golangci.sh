#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

if command -v golangci-lint >/dev/null 2>&1; then
  exit 0
fi

installer_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../install-golangci-lint" && pwd)"
action_yml="$installer_dir/action.yml"

input_default() {
  awk -v input="  $1:" '$0 == input {found = 1} found && /^    default:/ {print $2; exit}' "$action_yml"
}

GOLANGCI_LINT_VERSION="$(input_default version)" \
GOLANGCI_LINT_SHA256="$(input_default sha256)" \
GOLANGCI_LINT_SHA256_ARM64="$(input_default sha256-arm64)" \
  exec bash "$installer_dir/install-linux.sh"
