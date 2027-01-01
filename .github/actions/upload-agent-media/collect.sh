#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/shell-files.sh
source "${BASH_SOURCE[0]%/*}/../_shared/shell-files.sh"

: "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"
source_dir=.automation-context/media
limit_mib="${MEDIA_LIMIT_MIB:-50}"

[[ -d $source_dir ]] || exit 0
if [[ -L .automation-context || -L $source_dir ]]; then
  echo "::warning::The agent's media folder is a link, so nothing is uploaded." >&2
  exit 0
fi

files=()
collect_paths "upload-agent-media: find could not list the agent's videos and images; its error is above." \
  files find -P "$source_dir" -type f -links 1 \
  \( -name '*.webm' -o -name '*.mp4' -o -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' \) -print0
[[ ${#files[@]} -gt 0 ]] || exit 0

target="$(mktemp -d "$RUNNER_TEMP/agent-media.XXXXXXXX")"
cp --no-dereference --parents -- "${files[@]}" "$target/"

kept=()
recordings=()
for file in "${files[@]}"; do
  signature="$(head -c 12 -- "$target/$file" | od -An -v -tx1 | tr -d ' \n')"
  if [[ $file != *[$'":<>|*?\r\n']* && $signature =~ ^(89504e470d0a1a0a|ffd8ff|1a45dfa3|.{8}66747970) ]]; then
    kept+=("$target/$file")
    [[ $file != *.webm ]] || recordings+=("$target/$file")
  else
    rm -- "$target/$file"
  fi
done
dropped=$((${#files[@]} - ${#kept[@]}))
if ((dropped > 0)); then
  echo "::warning::$dropped of the agent's videos and images are not uploaded: each is no PNG, JPEG, WebM or MP4 inside, or its path has one of the characters \" : < > | * ? or a line break." >&2
fi
[[ ${#kept[@]} -gt 0 ]] || exit 0
[[ ${#recordings[@]} -eq 0 ]] || node "${BASH_SOURCE[0]%/*}/drop-padded-start.mjs" "${recordings[@]}"

size_mib=$(($(cat -- "${kept[@]}" | wc -c) / 1024 / 1024))
if ((size_mib >= limit_mib)); then
  echo "::warning::The agent's videos and images have $size_mib MiB. The limit is $limit_mib MiB, so nothing is uploaded." >&2
  exit 0
fi
printf 'path=%s\n' "$target/$source_dir" >>"$GITHUB_OUTPUT"
