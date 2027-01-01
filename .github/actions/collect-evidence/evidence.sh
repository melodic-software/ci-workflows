#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/shell-files.sh
source "${BASH_SOURCE[0]%/*}/../_shared/shell-files.sh"

: "${PR_NUMBER?}" "${HANDOVER_DIR:?}" "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"
run_url="${GITHUB_SERVER_URL:?}/${GITHUB_REPOSITORY:?}/actions/runs/${GITHUB_RUN_ID:?}"
max_files=50
max_image_bytes=$((10 * 1024 * 1024))

[[ $PR_NUMBER =~ ^[1-9][0-9]*$ && -d $HANDOVER_DIR ]] || exit 0
files=()
collect_paths "collect-evidence: find could not list the files of the recording; its error is above." \
  files find -P "$HANDOVER_DIR" -type f -print0
[[ ${#files[@]} -gt 0 ]] || exit 0
for file in "${files[@]}"; do
  if [[ ! $file =~ ^[^[:cntrl:]]+\.(webm|mp4|png|jpg|jpeg)$ ]]; then
    echo "::warning::The recording has a file that is no video or image by its name." >&2
    exit 1
  fi
done

target="$(mktemp -d "$RUNNER_TEMP/evidence.XXXXXXXX")"
body="$target/evidence.md"
text="$target/files.md"
echo "Recorded by the agent." >"$body"
printf 'The agent recorded these files:\n\n' >"$text"
attachments=()
for file in "${files[@]}"; do
  ((${#attachments[@]} < max_files)) || break
  label="${file#"$HANDOVER_DIR"/}"
  label="${label//[^A-Za-z0-9 ._\/-]/_}"
  alt=""
  if [[ $file =~ \.(png|jpg|jpeg)$ ]]; then
    (($(wc -c <"$file") <= max_image_bytes)) || continue
    alt="$label"
  fi
  attachment="$target/$((${#attachments[@]} + 1)).${file##*.}"
  mv -- "$file" "$attachment"
  attachments+=("$attachment")
  printf "\n\`%s\`\n\n![%s](./%s)\n" "$label" "$alt" "${attachment##*/}" >>"$body"
  printf -- "- \`%s\`\n" "$label" >>"$text"
done
skipped=$((${#files[@]} - ${#attachments[@]}))
if ((skipped > 0)); then
  echo "::warning::$skipped of the agent's videos and images are not attached: GitHub takes at most $max_files files, and images of at most 10 MiB." >&2
fi
[[ ${#attachments[@]} -gt 0 ]] || exit 0
printf '\nThe job Publish Evidence of [this run](%s) shows them here. If they are missing, that job names the reason.\n' "$run_url" >>"$text"
{
  printf 'path=%s\ntext-file=%s\nbody-file=%s\nattach<<END_OF_PATHS\n' "$target" "$text" "$body"
  printf '%s\n' "${attachments[@]}" END_OF_PATHS
} >>"$GITHUB_OUTPUT"
