# shellcheck shell=bash

# https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#stopping-and-starting-workflow-commands
print_without_commands() {
  local log="$1" resume_token
  resume_token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  printf '::stop-commands::%s\n' "$resume_token"
  cat -- "$log"
  [[ -z "$(tail -c1 -- "$log")" ]] || echo
  printf '::%s::\n' "$resume_token"
}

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
