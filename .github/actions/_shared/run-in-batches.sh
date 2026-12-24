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
  local capture batch=0 index=0 count=$# running=0 status=0 list log rc
  capture="$(mktemp -d)"
  while ((index < count)); do
    printf '%s\0' "${@:index+1:size}" >"$capture/$(printf '%06d' "$batch").files"
    index=$((index + size))
    batch=$((batch + 1))
  done
  for list in "$capture"/*.files; do
    if ((running >= jobs)); then
      wait -n || true
      running=$((running - 1))
    fi
    (
      mapfile -d "" -t batch_files <"$list"
      rc=0
      "${command[@]}" -- "${batch_files[@]}" >"${list%.files}.log" 2>&1 || rc=$?
      echo "$rc" >"${list%.files}.rc"
    ) &
    running=$((running + 1))
  done
  wait
  for list in "$capture"/*.files; do
    log="${list%.files}.log"
    [[ ! -s "$log" ]] || print_without_commands "$log"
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
