#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"
source_dir=.automation-context/media
limit_mib="${MEDIA_LIMIT_MIB:-200}"

[[ -d $source_dir ]] || exit 0
# Why: the upload runs outside the agent's sandbox, so a link could publish a file that the agent itself cannot read.
if [[ -L .automation-context || -L $source_dir ]]; then
  echo "::warning::The agent's media folder is a link, so nothing is uploaded." >&2
  exit 0
fi

mapfile -d '' -t files < <(
  find -P "$source_dir" -type f -links 1 \
    \( -name '*.webm' -o -name '*.mp4' -o -name '*.png' -o -name '*.jpg' \) -print0 | LC_ALL=C sort -z
)
[[ ${#files[@]} -gt 0 ]] || exit 0

size_mib=$(($(cat -- "${files[@]}" | wc -c) / 1024 / 1024))
if ((size_mib >= limit_mib)); then
  echo "::warning::The agent's videos and images have $size_mib MiB. The limit is $limit_mib MiB, so nothing is uploaded." >&2
  exit 0
fi

target="$(mktemp -d "$RUNNER_TEMP/agent-media.XXXXXXXX")"
cp --no-dereference --parents -- "${files[@]}" "$target/"
printf 'path=%s\n' "$target/$source_dir" >>"$GITHUB_OUTPUT"
