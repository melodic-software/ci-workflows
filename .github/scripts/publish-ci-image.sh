#!/usr/bin/env bash
set -euo pipefail

: "${IMAGE_NAME:?IMAGE_NAME is required}"
: "${ARCHIVE_PATH:?ARCHIVE_PATH is required}"
: "${REGISTRY_OWNER:?REGISTRY_OWNER is required}"
: "${COMMIT_SHA:?COMMIT_SHA is required}"
: "${GHCR_TOKEN:?GHCR_TOKEN is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

owner_lc="${REGISTRY_OWNER,,}"
repo_ref="ghcr.io/${owner_lc}/${IMAGE_NAME}"
short_sha="${COMMIT_SHA:0:12}"

printf '%s\n' "$GHCR_TOKEN" |
  docker login ghcr.io --username "${GITHUB_ACTOR:-github-actions}" --password-stdin

loaded_id="$(docker load --input "$ARCHIVE_PATH" | awk '/Loaded image/{print $NF}' | tail -n 1)"
[[ -n "$loaded_id" ]] || {
  echo "::error::Failed to resolve loaded image ID from ${ARCHIVE_PATH}" >&2
  exit 1
}

docker tag "$loaded_id" "${repo_ref}:sha-${short_sha}"
docker tag "$loaded_id" "${repo_ref}:latest"
docker push "${repo_ref}:sha-${short_sha}"
docker push "${repo_ref}:latest"

digest="$(docker inspect --format='{{index .RepoDigests 0}}' "${repo_ref}:sha-${short_sha}" | awk -F'@' '{print $2}')"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
  echo "::error::Missing pushed digest for ${repo_ref}:sha-${short_sha}" >&2
  exit 1
}

{
  echo "name=${repo_ref}"
  echo "digest=${digest}"
} >>"$GITHUB_OUTPUT"
