#!/usr/bin/env bash
set -euo pipefail

# Why: GitHub finds an artifact only by its exact name, so the set of names is closed:
# names.json's name for a ZIP of several files, with one of its suffixes for a single file.
# delete-evidence reads the same file.
NAMES="$(dirname -- "${BASH_SOURCE[0]}")/names.json"

suffix_of() {
  [[ $1 =~ ^[^[:cntrl:]]+\.([a-z0-9]+)$ ]] &&
    jq -er --arg extension "${BASH_REMATCH[1]}" '.extensions[$extension] // empty' "$NAMES"
}

stage() {
  : "${PR_NUMBER?}" "${HANDOVER_DIR:?}" "${SETTINGS:?}" "${GITHUB_OUTPUT:?}"
  [[ $PR_NUMBER =~ ^[1-9][0-9]*$ && -d $HANDOVER_DIR ]] || return 0
  local -a files
  mapfile -d '' -t files < <(find -P "$HANDOVER_DIR" -type f -print0)
  [[ ${#files[@]} -gt 0 ]] || return 0
  local file
  for file in "${files[@]}"; do
    if ! suffix_of "$file" >/dev/null; then
      echo "::warning::The recording has a file that is no video or image by its name." >&2
      return 1
    fi
  done
  local name
  name="$(jq -er --arg number "$PR_NUMBER" '.name | sub("\\{number\\}"; $number)' "$NAMES")"
  local path="$HANDOVER_DIR" archive=true
  if [[ ${#files[@]} -eq 1 ]]; then
    local extension
    extension="$(suffix_of "${files[0]}")"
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
  local grace_days deleted expires
  grace_days="$(jq -er '.gracePeriodDays' <<<"$SETTINGS")"
  case $grace_days in
    0) deleted="on the day the pull request closes" ;;
    1) deleted="1 day after the pull request closes" ;;
    *) deleted="$grace_days days after the pull request closes" ;;
  esac
  # Why: GitHub can shorten the requested retention, so only the API knows the date.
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
- The files are deleted $deleted.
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
