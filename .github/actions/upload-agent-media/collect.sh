#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"
source_dir=.automation-context/media
limit_mib="${MEDIA_LIMIT_MIB:-50}"

[[ -d $source_dir ]] || exit 0
# Why: the upload runs outside the agent's sandbox, so a link could publish a file that the agent itself cannot read.
if [[ -L .automation-context || -L $source_dir ]]; then
  echo "::warning::The agent's media folder is a link, so nothing is uploaded." >&2
  exit 0
fi

mapfile -d '' -t files < <(
  find -P "$source_dir" -type f -links 1 \
    \( -name '*.webm' -o -name '*.mp4' -o -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' \) -print0 | LC_ALL=C sort -z
)
[[ ${#files[@]} -gt 0 ]] || exit 0

size_mib=$(($(cat -- "${files[@]}" | wc -c) / 1024 / 1024))
if ((size_mib >= limit_mib)); then
  echo "::warning::The agent's videos and images have $size_mib MiB. The limit is $limit_mib MiB, so nothing is uploaded." >&2
  exit 0
fi

target="$(mktemp -d "$RUNNER_TEMP/agent-media.XXXXXXXX")"
cp --no-dereference --parents -- "${files[@]}" "$target/"

dropped=0
for file in "${files[@]}"; do
  case "$(head -c 12 -- "$target/$file" | od -An -v -tx1 | tr -d ' \n')" in
    89504e470d0a1a0a* | ffd8ff* | 1a45dfa3* | ????????66747970*) ;;
    *)
      rm -- "$target/$file"
      dropped=$((dropped + 1))
      ;;
  esac
done
if ((dropped > 0)); then
  echo "::warning::$dropped of the agent's videos and images are no PNG, JPEG, WebM or MP4 inside, so they are not uploaded." >&2
fi
((dropped < ${#files[@]})) || exit 0
printf 'path=%s\n' "$target/$source_dir" >>"$GITHUB_OUTPUT"
