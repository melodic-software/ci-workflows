#!/bin/sh
# shellcheck shell=sh
src=$(printf '%s\n' "$0" | tr '\134' '/')
case "$src" in
  */info/lefthook-remotes/*) ;;
  *) exit 0 ;;
esac
[ "$#" -gt 0 ] || exit 0
PATHS=$(
  printf '%s\n' "$@"
  printf x
)
PATHS=${PATHS%x}
export PATHS
exec bash "${src%/*}/../../.github/actions/check-exec-bit/check-exec-bit.sh"
