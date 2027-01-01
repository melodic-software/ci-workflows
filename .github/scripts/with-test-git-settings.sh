#!/usr/bin/env bash
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset STANDARDS_DIR
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
exec "$@"
