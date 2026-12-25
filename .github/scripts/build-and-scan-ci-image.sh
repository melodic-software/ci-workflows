#!/usr/bin/env bash
set -euo pipefail

: "${IMAGE_NAME:?IMAGE_NAME is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

out_dir="${RUNNER_TEMP}/ci-image-${IMAGE_NAME}"
mkdir -p "$out_dir"
tar_path="${out_dir}/${IMAGE_NAME}.tar"

docker buildx build \
  --file "images/${IMAGE_NAME}/Dockerfile" \
  --output "type=docker,dest=${tar_path}" \
  "images/${IMAGE_NAME}"

osv_bin="$(bash .github/actions/check-static-analysis/install-osv.sh)"
set +e
"$osv_bin" scan image --archive "$tar_path"
rc=$?
set -e
if ((rc == 1)); then
  echo "::warning title=OSV image findings::OSV-Scanner reported vulnerabilities in ${IMAGE_NAME}; review base image updates."
elif ((rc != 0)); then
  echo "::error::OSV-Scanner image scan failed for ${IMAGE_NAME} with exit code ${rc}." >&2
  exit "$rc"
fi

echo "archive=${tar_path}" >>"$GITHUB_OUTPUT"
