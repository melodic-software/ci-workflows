# shellcheck shell=bash

standards_fail() {
  echo "::error::download-standards: $*" >&2
  exit 1
}

standards_retry() {
  local what="$1" attempt=0 status
  shift
  while :; do
    status=0
    timeout 60 "$@" || status=$?
    ((status == 0)) && return 0
    ((++attempt < 3)) || standards_fail "$what failed after 3 tries (exit $status)"
    echo "::warning::download-standards: $what failed on try $attempt (exit $status); retrying" >&2
    sleep "$((RANDOM % (2 * attempt + 1)))"
  done
}

standards_config() {
  local given="$1" default="$2" source="$3" checkout
  if [[ -e $given || -L $given ]]; then
    printf '%s\n' "$given"
    return 0
  fi
  if [[ $given != "$default" ]]; then
    echo "::error::config file not found: $given. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out. Not a fix: an empty file at that path." >&2
    return 2
  fi
  checkout="$(bash "${BASH_SOURCE[0]%/*}/checkout.sh")" || return 2
  if [[ ! -f $checkout/$source ]]; then
    echo "::error::the repository has no $given, and melodic-software/standards at ${checkout##*/} has no $source. Fix: restore $source in melodic-software/standards, or commit $given in this repository if it needs its own rules. Not a fix: an empty $given." >&2
    return 2
  fi
  echo "The repository has no $given; using $source from melodic-software/standards at ${checkout##*/}." >&2
  printf '%s\n' "$checkout/$source"
}
