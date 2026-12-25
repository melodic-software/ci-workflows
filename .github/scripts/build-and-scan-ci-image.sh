#!/usr/bin/env bash
set -euo pipefail

: "${IMAGE_NAME:?IMAGE_NAME is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

out_dir="${RUNNER_TEMP}/ci-image-${IMAGE_NAME}"
mkdir -p "$out_dir"
tar_path="${out_dir}/${IMAGE_NAME}.tar"
osv_report="${out_dir}/osv-report.json"

docker buildx build \
  --load \
  --tag "local/${IMAGE_NAME}:scan" \
  --file "images/${IMAGE_NAME}/Dockerfile" \
  "images/${IMAGE_NAME}"
docker save --output "${tar_path}" "local/${IMAGE_NAME}:scan"

osv_bin="$(bash .github/actions/check-static-analysis/install-osv.sh)"
set +e
"$osv_bin" scan image --format json --output "$osv_report" --archive "$tar_path"
rc=$?
set -e

if ((rc != 0 && rc != 1)); then
  echo "::error::OSV-Scanner image scan failed for ${IMAGE_NAME} with exit code ${rc}." >&2
  exit "$rc"
fi

if ((rc == 1)); then
  fixable_high="$(
    jq '[
      .results[]?.packages[]?.vulnerabilities[]?
      | select(
          any(.affected[]?.ranges[]?.events[]?; has("fixed"))
          and (
            (.database_specific.severity // "" | ascii_upcase | IN("HIGH", "CRITICAL"))
            or any(.severity[]?; (.score // "" | tonumber? // 0) >= 7)
          )
        )
      | .id
    ] | unique | length' "$osv_report"
  )"
  if ((fixable_high > 0)); then
    echo "::error title=OSV image gate blocked::${IMAGE_NAME} has ${fixable_high} fixable HIGH/CRITICAL vulnerability(ies); refresh base image before publishing." >&2
    exit 1
  fi
  echo "::warning title=OSV image findings::OSV-Scanner reported non-blocking vulnerabilities in ${IMAGE_NAME} (0 fixable HIGH/CRITICAL)."
fi

echo "archive=${tar_path}" >>"$GITHUB_OUTPUT"
