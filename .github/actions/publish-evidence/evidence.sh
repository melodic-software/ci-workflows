#!/usr/bin/env bash
set -euo pipefail

# Artifact names of the evidence of pull request <n>. The clean-up finds them by exact name, so these
# are all of them:
#   pr-<n>-evidence                        a ZIP of several files
#   pr-<n>-evidence.{webm,mp4,png,jpg}     one file, uploaded unzipped (its file name is its name)

stage() {
  : "${PR_NUMBER?}" "${HANDOVER_DIR:?}" "${GITHUB_OUTPUT:?}"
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
  printf 'name=%s\npath=%s\narchive=%s\n' "$name" "$path" "$archive" >>"$GITHUB_OUTPUT"
}

document() {
  : "${ARTIFACT_ID:?}" "${ARTIFACT_URL:?}" "${COMMIT:?}" "${GRACE_PERIOD_DAYS:?}" \
    "${RETENTION_DAYS:?}" "${REPOSITORY:?}" "${BODY_FILE:?}"
  local expires days="days"
  # Why: GitHub can shorten the requested retention, so only the API knows the date.
  if expires="$(gh api "repos/$REPOSITORY/actions/artifacts/$ARTIFACT_ID" --jq .expires_at)" &&
    [[ $expires =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]]; then
    expires="${expires%%T*}"
  else
    echo "::warning::The expiry date of the recording could not be read with this token." >&2
    expires="unknown (requested: $RETENTION_DAYS days after the upload)"
  fi
  [[ $GRACE_PERIOD_DAYS != 1 ]] || days="day"
  cat >"$BODY_FILE" <<BODY
## Evidence

[Recording of the agent]($ARTIFACT_URL)

- Commit shown: $COMMIT
- Expires: $expires
- The files are deleted $GRACE_PERIOD_DAYS $days after this pull request closes.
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
