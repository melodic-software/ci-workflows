#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
config_path="${CONFIG_PATH:-automation.json}"
command_str="${INPUT_COMMAND:-}"
mode="${INPUT_MODE:-}"
seed_flag="${INPUT_SEED_FLAG:-}"

if [[ -z "$command_str" && -f "$config_path" ]] && command -v jq >/dev/null 2>&1; then
  command_str="$(jq -r '.checks.statefulVerification.command // empty' "$config_path")"
  if [[ -z "$mode" ]]; then
    mode="$(jq -r '.checks.statefulVerification.mode // empty' "$config_path")"
  fi
  if [[ -z "$seed_flag" ]]; then
    seed_flag="$(jq -r '.checks.statefulVerification.seedFlag // empty' "$config_path")"
  fi
fi

if [[ -z "${command_str//[[:space:]]/}" ]]; then
  {
    echo "configured=false"
    echo "mode="
    echo "outcome=skipped"
    echo "evidence-dir="
    echo "evidence-count=0"
    echo "manifest-path="
    echo "attach-eligible=false"
    echo "should-fail=false"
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

start_ms="$(date +%s%3N 2>/dev/null || echo 0)"
run_rc=0
(
  export STATEFUL_VERIFY_MODE="$mode"
  export STATEFUL_VERIFY_EVIDENCE_DIR="$evidence_dir"
  if [[ -n "$seed_flag" ]]; then
    export STATEFUL_VERIFY_SEED_FLAG="$seed_flag"
  fi
  bash -eo pipefail -c "$command_str"
) >"$evidence_dir/verification.log" 2>&1 || run_rc=$?
end_ms="$(date +%s%3N 2>/dev/null || echo 0)"
duration_ms=0
if [[ "$start_ms" =~ ^[0-9]+$ && "$end_ms" =~ ^[0-9]+$ && "$end_ms" -ge "$start_ms" ]]; then
  duration_ms=$((end_ms - start_ms))
fi

cat "$evidence_dir/verification.log"

if command -v ffmpeg >/dev/null 2>&1; then
  while IFS= read -r -d '' webm_file; do
    mp4_file="${webm_file%.webm}.mp4"
    if [[ ! -f "$mp4_file" ]]; then
      ffmpeg -y -loglevel error -i "$webm_file" \
        -vf "scale=min(1280\\,iw):-2" \
        -c:v libx264 -pix_fmt yuv420p -movflags +faststart \
        "$mp4_file" || echo "::warning::ffmpeg transcode failed for ${webm_file}"
    fi
  done < <(find "$evidence_dir" -type f -name '*.webm' -print0)
fi

outcome="failure"
if ((run_rc == 0)); then
  outcome="success"
fi

manifest_path="$evidence_dir/evidence-manifest.v1.json"
evidence_count="$(node "$here/write-manifest.mjs" "$evidence_dir" "$mode" "$outcome" "$duration_ms" "$manifest_path")"

attach_eligible=false
if [[ "${EVENT_NAME:-}" == "pull_request" && -n "${BASE_REPO:-}" && "${HEAD_REPO:-}" == "${BASE_REPO:-}" && "${evidence_count:-0}" != "0" ]]; then
  attach_eligible=true
fi

should_fail=false
if [[ "$outcome" != "success" ]]; then
  if [[ "${ENFORCEMENT_MODE:-enforcing}" == "advisory" ]]; then
    echo "::warning title=Stateful verification (advisory)::checks.statefulVerification failed; continuing in advisory mode."
  else
    should_fail=true
  fi
fi

{
  echo "configured=true"
  echo "mode=${mode}"
  echo "outcome=${outcome}"
  echo "evidence-dir=${evidence_dir}"
  echo "evidence-count=${evidence_count}"
  echo "manifest-path=${manifest_path}"
  echo "attach-eligible=${attach_eligible}"
  echo "should-fail=${should_fail}"
} >>"$GITHUB_OUTPUT"
