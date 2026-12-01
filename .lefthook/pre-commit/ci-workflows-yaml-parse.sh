#!/bin/sh
# shellcheck shell=sh
src=$(printf '%s\n' "$0" | tr '\134' '/')
case "$src" in
  */info/lefthook-remotes/*) ;;
  *) exit 0 ;;
esac
command -v yq >/dev/null 2>&1 || exit 0
status=0
for f in "$@"; do
  case "$f" in
    *.yml | *.yaml) ;;
    *) continue ;;
  esac
  [ -f "$f" ] || continue
  if ! out=$(yq '.' "$f" 2>&1 >/dev/null); then
    printf '%s\n' "$out" >&2
    status=1
  fi
done
exit "$status"
