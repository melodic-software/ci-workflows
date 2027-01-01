#!/usr/bin/env bash
set -uo pipefail

library="${1:?}" folder="${2:?}"
# shellcheck source=/dev/null
MELODIC_SETUP_LIBONLY=1 source "$library"
LOG="$folder/system-packages.log"
export SETUP_LOG="$LOG" DEGRADED_EVENTS=/dev/null
run_apt() { sudo -n apt-get -o DPkg::Lock::Timeout=60 "$@"; }
install_apt_hook_tools
