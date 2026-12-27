#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
jsonschema_dir="$(cd -- "$action_dir/../check-jsonschema" && pwd)"
jsonschema_run="$jsonschema_dir/run.sh"
jsonschema_action="$jsonschema_dir/action.yml"

version="$(awk '/^  version:/{f=1;next} f && /^  [^ ]/{f=0} f && /^    default:/{gsub(/^    default:[[:space:]]*|\x27|"/, ""); print; exit}' "$jsonschema_action")"
: "${version:?check-configuration-schemas: unable to read check-jsonschema default version}"
pyver="$(awk '/^  python-version:/{f=1;next} f && /^  [^ ]/{f=0} f && /^    default:/{gsub(/^    default:[[:space:]]*|\x27|"/, ""); print; exit}' "$jsonschema_action")"
if [[ -n "$pyver" && -z "${UV_PYTHON:-}" ]]; then
  export UV_PYTHON="$pyver"
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

run_one() {
  local name="$1" builtin="$2" files="$3"
  local log_file="$tmp_dir/$name.log"
  local rc_file="$tmp_dir/$name.rc"
  (
    export FILES="$files"
    export BUILTIN="$builtin"
    export SCHEMAFILE=''
    export NO_CACHE='false'
    export OUTPUT_FORMAT=''
    export DEFAULT_FILETYPE=''
    export VERSION="$version"
    export OPTIONS_JSON='{}'
    bash "$jsonschema_run" >"$log_file" 2>&1
  )
  printf '%s\n' "$?" >"$rc_file"
}

pids=()
names=()

if [[ "${RUN_AUTOMATION_CONFIG:-false}" == "true" ]]; then
  names+=("automation-config")
  run_one "automation-config" "" "${AUTOMATION_FILES:?}" &
  pids+=("$!")
fi
if [[ "${RUN_DEPENDABOT_CONFIG:-false}" == "true" ]]; then
  names+=("dependabot-config")
  run_one "dependabot-config" "vendor.dependabot" ".github/dependabot.yml .github/dependabot.yaml" &
  pids+=("$!")
fi
if [[ "${RUN_WORKFLOWS:-false}" == "true" ]]; then
  names+=("workflows")
  run_one "workflows" "vendor.github-workflows" ".github/workflows/*.yml .github/workflows/*.yaml" &
  pids+=("$!")
fi

for pid in "${pids[@]}"; do
  wait "$pid" || true
done

failed=0
record_outcome() {
  local name="$1" active="$2"
  if [[ "$active" != "true" ]]; then
    printf '%s-outcome=skipped\n' "$name" >>"${GITHUB_OUTPUT:?}"
    return 0
  fi
  if [[ -f "$tmp_dir/$name.log" ]]; then
    cat -- "$tmp_dir/$name.log"
  fi
  local rc=1
  if [[ -f "$tmp_dir/$name.rc" ]]; then
    rc="$(cat -- "$tmp_dir/$name.rc")"
  fi
  if [[ "$rc" -eq 0 ]]; then
    printf '%s-outcome=success\n' "$name" >>"${GITHUB_OUTPUT:?}"
    return 0
  fi
  printf '%s-outcome=failure\n' "$name" >>"${GITHUB_OUTPUT:?}"
  failed=1
}

record_outcome "automation-config" "${RUN_AUTOMATION_CONFIG:-false}"
record_outcome "dependabot-config" "${RUN_DEPENDABOT_CONFIG:-false}"
record_outcome "workflows" "${RUN_WORKFLOWS:-false}"

exit "$failed"
