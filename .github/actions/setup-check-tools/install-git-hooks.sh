#!/usr/bin/env bash
set -uo pipefail

library="${1:?}" folder="${2:?}"
name_author() {
  git config --local "user.$1" >/dev/null || git config --local "user.$1" "$2"
}
name_author name automation
name_author email automation@localhost

# shellcheck source=/dev/null
MELODIC_SETUP_LIBONLY=1 source "$library"
LOG="$folder/install.log"
export SETUP_LOG="$LOG" DEGRADED_EVENTS="$folder/missing-tools"
install_checkout_hooks "$PWD"
