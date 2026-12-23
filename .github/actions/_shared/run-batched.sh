# shellcheck shell=bash

run_batched() {
  local tool="$1" batch_size="$2" jobs="$3" capture index list log rc status=0
  local -n batched_files="$4"
  shift 4
  capture="$(mktemp -d)"
  for ((index = 0; index < ${#batched_files[@]}; index += batch_size)); do
    printf '%s\0' "${batched_files[@]:index:batch_size}" >"$capture/$(printf '%06d' "$((index / batch_size))").files"
  done
  # shellcheck disable=SC2016 # xargs bash -c expands variables inside the child worker.
  printf '%s\0' "$capture"/*.files | xargs -0 -n 1 -P "$jobs" bash -c '
    list="${!#}"
    set -- "${@:1:$#-1}"
    mapfile -d "" -t batch <"$list"
    "$@" "${batch[@]}" >"${list%.files}.log" 2>&1
    echo "$?" >"${list%.files}.rc"
  ' _ "$@"
  for list in "$capture"/*.files; do
    log="${list%.files}.log"
    [[ ! -f "$log" ]] || cat -- "$log"
    if [[ -f "${list%.files}.rc" ]]; then
      rc="$(<"${list%.files}.rc")"
    else
      echo "::error::$tool: batch ${list##*/} finished without reporting a status."
      rc=2
    fi
    ((rc <= status)) || status=$rc
  done
  rm -rf -- "$capture"
  # shellcheck disable=SC2034 # The scripts that source this file read it.
  RUN_BATCHED_RC="$status"
}
