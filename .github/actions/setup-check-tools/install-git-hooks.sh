#!/usr/bin/env bash
set -uo pipefail

library="${1:?}" folder="${2:?}"
# shellcheck source=/dev/null
MELODIC_SETUP_LIBONLY=1 source "$library"
LOG="$folder/install.log"
export SETUP_LOG="$LOG" DEGRADED_EVENTS="$folder/missing-tools"
install_checkout_hooks "$PWD"
