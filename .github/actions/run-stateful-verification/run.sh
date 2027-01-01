#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../_shared/shell-files.sh
source "$here/../_shared/shell-files.sh"
config_path="${CONFIG_PATH:-automation.json}"
command_str="${INPUT_COMMAND:-}"
mode="${INPUT_MODE:-}"
seed_flag="${INPUT_SEED_FLAG:-}"

cfg_tmp=""
trap 'rm -f -- "${cfg_tmp:-}"' EXIT

if [[ -f "$config_path" ]]; then
  mkdir -p -- "${RUNNER_TEMP:-/tmp}"
  cfg_tmp="$(mktemp "${RUNNER_TEMP:-/tmp}/stateful-cfg.XXXXXXXX")"
  node "$here/stateful-io.mjs" read-config "$config_path" >"$cfg_tmp"
  cfg_fields=()
  mapfile -d '' -t cfg_fields <"$cfg_tmp"
  rm -f -- "$cfg_tmp"
  cfg_tmp=""
  [[ -n "$command_str" ]] || command_str="${cfg_fields[0]:-}"
  [[ -n "$mode" ]] || mode="${cfg_fields[1]:-}"
  [[ -n "$seed_flag" ]] || seed_flag="${cfg_fields[2]:-}"
fi

if [[ -z "${command_str//[[:space:]]/}" ]]; then
  {
    echo "configured=false"
    echo "mode="
    echo "outcome=skipped"
    echo "evidence-dir="
    echo "evidence-count=0"
    echo "manifest-path="
    echo "should-fail=false"
    echo "artifact-name="
  } >>"$GITHUB_OUTPUT"
  exit 0
fi

case "$mode" in
  tui | web | api) ;;
  *)
    echo "::error::checks.statefulVerification.mode must be one of tui, web, api (got '${mode:-empty}')" >&2
    exit 1
    ;;
esac

evidence_dir="${RUNNER_TEMP:-/tmp}/stateful-verification-evidence"
rm -rf -- "$evidence_dir"
mkdir -p -- "$evidence_dir"

artifact_suffix="${ARTIFACT_SUFFIX:-}"
artifact_name="stateful-verification-evidence-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
if [[ -n "$artifact_suffix" ]]; then
  artifact_name="${artifact_name}-${artifact_suffix}"
fi

{
  echo "configured=true"
  echo "mode=${mode}"
  echo "evidence-dir=${evidence_dir}"
  echo "artifact-name=${artifact_name}"
} >>"$GITHUB_OUTPUT"

start_ms="$(date +%s%3N 2>/dev/null || echo 0)"
set +e
(
  export STATEFUL_VERIFY_MODE="$mode"
  export STATEFUL_VERIFY_EVIDENCE_DIR="$evidence_dir"
  if [[ -n "$seed_flag" ]]; then
    export STATEFUL_VERIFY_SEED_FLAG="$seed_flag"
  fi
  if command -v setsid >/dev/null 2>&1; then
    setsid bash -eo pipefail -c "$command_str" >"$evidence_dir/verification.log" 2>&1 &
    cmd_pid=$!
    wait "$cmd_pid"
    rc=$?
    kill -- -"$cmd_pid" 2>/dev/null || true
    exit "$rc"
  else
    bash -eo pipefail -c "$command_str" >"$evidence_dir/verification.log" 2>&1
  fi
)
run_rc=$?
set -e
cat "$evidence_dir/verification.log"
end_ms="$(date +%s%3N 2>/dev/null || echo 0)"
duration_ms=0
if [[ "$start_ms" =~ ^[0-9]+$ && "$end_ms" =~ ^[0-9]+$ && "$end_ms" -ge "$start_ms" ]]; then
  duration_ms=$((end_ms - start_ms))
fi

if command -v ffmpeg >/dev/null 2>&1; then
  webm_files=()
  collect_paths "run-stateful-verification: find could not list the recordings in $evidence_dir; its error is above." \
    webm_files find "$evidence_dir" -type f -name '*.webm' -print0
  for webm_file in "${webm_files[@]}"; do
    mp4_file="${webm_file%.webm}.mp4"
    if [[ ! -f "$mp4_file" ]]; then
      ffmpeg -nostdin -y -loglevel error -i "$webm_file" \
        -vf "scale=min(1280\\,iw):-2" \
        -c:v libx264 -pix_fmt yuv420p -movflags +faststart \
        "$mp4_file" </dev/null || echo "::warning::ffmpeg transcode failed for ${webm_file}"
    fi
  done
fi

outcome="failure"
if ((run_rc == 0)); then
  outcome="success"
fi

manifest_path="$evidence_dir/evidence-manifest.v1.json"
evidence_count="$(node "$here/stateful-io.mjs" write-manifest "$evidence_dir" "$mode" "$outcome" "$duration_ms" "$manifest_path")"

should_fail=false
if [[ "$outcome" != "success" ]]; then
  if [[ "${ENFORCEMENT_MODE:-enforcing}" == "advisory" ]]; then
    echo "::warning title=Stateful verification (advisory)::checks.statefulVerification failed; continuing in advisory mode."
  else
    should_fail=true
  fi
fi

{
  echo "outcome=${outcome}"
  echo "evidence-count=${evidence_count}"
  echo "manifest-path=${manifest_path}"
  echo "should-fail=${should_fail}"
} >>"$GITHUB_OUTPUT"
