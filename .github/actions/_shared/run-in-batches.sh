# shellcheck shell=bash

run_in_batches() {
  local label="$1" jobs="$2" size="$3"
  shift 3
  local -a command=()
  while [[ "$1" != -- ]]; do
    command+=("$1")
    shift
  done
  shift
  local capture batch=0 index=0 count=$# status=0 list log rc
  capture="$(mktemp -d)"
  while ((index < count)); do
    printf '%s\0' "${@:index+1:size}" >"$capture/$(printf '%06d' "$batch").files"
    index=$((index + size))
    batch=$((batch + 1))
  done
  # shellcheck disable=SC2016 # false-positive: the child bash expands these variables.
  printf '%s\0' "$capture"/*.files | xargs -0 -n 1 -P "$jobs" bash -c '
    list="${!#}"
    set -- "${@:1:$#-1}"
    mapfile -d "" -t batch <"$list"
    "$@" -- "${batch[@]}" >"${list%.files}.log" 2>&1
    echo "$?" >"${list%.files}.rc"
  ' _ "${command[@]}" || true
  for list in "$capture"/*.files; do
    log="${list%.files}.log"
    [[ ! -f "$log" ]] || cat -- "$log"
    if [[ -s "${list%.files}.rc" ]]; then
      rc="$(<"${list%.files}.rc")"
    else
      echo "::error::$label: batch ${list##*/} finished without reporting a status."
      rc=2
    fi
    ((rc <= status)) || status=$rc
  done
  rm -rf -- "$capture"
  return "$status"
}
