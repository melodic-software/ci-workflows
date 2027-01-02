#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/shell-files.sh
source "${BASH_SOURCE[0]%/*}/../_shared/shell-files.sh"

stage() {
  : "${PR_NUMBER?}" "${HANDOVER_DIR:?}" "${SETTINGS:?}" "${GITHUB_OUTPUT:?}"
  [[ $PR_NUMBER =~ ^[1-9][0-9]*$ && -d $HANDOVER_DIR ]] || return 0
  local -a files=()
  collect_paths "publish-evidence: find could not list the files of the recording; its error is above." \
    files find -P "$HANDOVER_DIR" -type f -print0
  [[ ${#files[@]} -gt 0 ]] || return 0
  local file
  for file in "${files[@]}"; do
    if [[ ! $file =~ ^[^[:cntrl:]]+\.(webm|mp4|png|jpg|jpeg)$ ]]; then
      echo "::warning::The recording has a file that is no video or image by its name." >&2
      return 1
    fi
  done
  local name="pr-$PR_NUMBER-evidence" path="$HANDOVER_DIR" archive=true
  if [[ ${#files[@]} -eq 1 ]]; then
    local extension="${files[0]##*.}"
    [[ $extension != jpeg ]] || extension=jpg
    path="$(mktemp -d "${RUNNER_TEMP:?}/evidence.XXXXXXXX")/$name.$extension"
    mv -- "${files[0]}" "$path"
    name="$name.$extension"
    archive=false
  fi
  local retention_days
  retention_days="$(jq -er '.retentionDays' <<<"$SETTINGS")"
  printf 'name=%s\npath=%s\narchive=%s\nretention-days=%s\n' \
    "$name" "$path" "$archive" "$retention_days" >>"$GITHUB_OUTPUT"
}

document() {
  : "${ARTIFACT_ID:?}" "${ARTIFACT_URL:?}" "${COMMIT:?}" \
    "${RETENTION_DAYS:?}" "${REPOSITORY:?}" "${BODY_FILE:?}" "${SETTINGS:?}"
  local days_after_close deleted expires
  days_after_close="$(jq -er '.retentionDaysAfterClose' <<<"$SETTINGS")"
  case $days_after_close in
    0) deleted="on the day the pull request closes" ;;
    1) deleted="1 day after the pull request closes" ;;
    *) deleted="$days_after_close days after the pull request closes" ;;
  esac
  if expires="$(gh api "repos/$REPOSITORY/actions/artifacts/$ARTIFACT_ID" --jq .expires_at)" &&
    [[ $expires =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]]; then
    expires="${expires%%T*}"
  else
    echo "::warning::The expiry date of the recording could not be read with this token." >&2
    expires="unknown (requested: $RETENTION_DAYS days after the upload)"
  fi
  cat >"$BODY_FILE" <<BODY
## Evidence

[Recording of the agent]($ARTIFACT_URL)

- Commit shown: $COMMIT
- Expires: $expires
- The evidence is deleted $deleted.
BODY
}

case "${1:-}" in
  stage) stage ;;
  document) document ;;
  *)
    echo "evidence.sh: expected stage or document" >&2
    exit 2
    ;;
esac
