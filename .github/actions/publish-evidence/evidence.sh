#!/usr/bin/env bash
set -euo pipefail

# Artifact names of the evidence of pull request <n>. GitHub finds an artifact only by its exact name,
# so these are all of them:
#   pr-<n>-evidence                        a ZIP of several files
#   pr-<n>-evidence.{webm,mp4,png,jpg}     one file, uploaded unzipped (its file name is its name)

stage() {
  : "${PR_NUMBER?}" "${HANDOVER_DIR:?}" "${SETTINGS:?}" "${GITHUB_OUTPUT:?}"
  [[ $PR_NUMBER =~ ^[1-9][0-9]*$ && -d $HANDOVER_DIR ]] || return 0
  local -a files
  mapfile -d '' -t files < <(find -P "$HANDOVER_DIR" -type f -print0)
  [[ ${#files[@]} -gt 0 ]] || return 0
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
    "${RETENTION_DAYS:?}" "${REPOSITORY:?}" "${BODY_FILE:?}"
  local expires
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
