#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${MANIFEST?}" "${TARGET?}"

source_root=.standards-src
target_root=.target
engine="$source_root/distribution/sync-manifest.sh"
target_args=(--source-root "$source_root" --target "$TARGET")
manifest_args=("${target_args[@]}" --manifest "$MANIFEST")
checkout=(--target-root "$target_root")
update="update-shared-files"

bash "$engine" apply "${manifest_args[@]}" "${checkout[@]}"
if bash "$engine" --help | grep -E "(^|[[:space:]])$update([[:space:]]|$)" >/dev/null; then
  bash "$engine" "$update" "${target_args[@]}" "${checkout[@]}"
fi
