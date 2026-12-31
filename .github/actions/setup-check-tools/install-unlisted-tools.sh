#!/usr/bin/env bash
set -uo pipefail

STANDARDS_CHECKOUT="${1:?}" folder="${2:?}"
library="$STANDARDS_CHECKOUT/components/cloud-environment/setup.sh"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
MELODIC_SETUP_LIBONLY=1 source "$library"
LOG="$folder/unlisted.log"
export SETUP_LOG="$LOG" DEGRADED_EVENTS="$folder/missing-tools" HOOK_BIN_DIR="$folder/python/bin"
installer="$here/../_shared/install-release.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pin_of() { sed -n "s/^ *$1='\([^']*\)'$/\1/p" "$library" | head -n 1; }

install_gh() {
  local version
  version="$(pin_of GH_VERSION)"
  SHA256="$(pin_of GH_SHA256)" \
  URL="https://github.com/cli/cli/releases/download/v$version/gh_${version}_linux_amd64.tar.gz" \
  ARCHIVE_MEMBER="gh_${version}_linux_amd64/bin/gh" \
    install_release_binary gh "$installer" "$work"
}

install_lychee() {
  local action="$here/../install-lychee/action.yml" version
  version="$(action_default "$action" version)"
  SHA256="$(action_default "$action" sha256)" \
  URL="$(linux_install_env "$action" URL "$version")" \
  ARCHIVE_MEMBER="$(linux_install_env "$action" ARCHIVE_MEMBER "$version")" \
    install_release_binary lychee "$installer" "$work"
}

is_listed() {
  grep -qsE "(report_hook_tool|install_pinned_gh_extensions) $1( |$)" "$library" \
    "$STANDARDS_CHECKOUT/components/cloud-environment/install-git-hook-tools.sh"
}
for tool in gh lychee; do
  ! is_listed "$tool" || continue
  (
    "install_$tool"
    report_hook_tool "$tool" "$?"
  ) &
done
is_listed github/gh-actions-lock || install_pinned_gh_extensions github/gh-actions-lock
wait
