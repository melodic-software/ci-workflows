#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Keep a sync target linked to the shared policy of melodic-software/standards.

Setting conventions.standardsRepository to "melodic-software/standards" in
automation.json makes the shared policy apply. During migration, the legacy
line `standards_repository: melodic-software/standards` in source-control.yaml
is accepted when automation.json is absent or omits
conventions.standardsRepository. The legacy comment policy reads the file in
the convention home that AGENTS.md or CLAUDE.md names; review, Dependabot
merge and version bump read docs/conventions. Without another convention home
these are the same file.

Usage: standards-link.sh touched <paths-file>
        standards-link.sh check <tree>

  touched   print true when the NUL-separated <paths-file> names a file that can
            change the link, else false
  check     exit 1 unless the working tree <tree> holds the link. Needs
            STANDARDS_ROOT, a checkout of melodic-software/standards.
EOF
}

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$here/lib.sh"

readonly EXPECTED_REPOSITORY=melodic-software/standards
readonly AUTOMATION_FILE=automation.json
readonly LINK="standards_repository: $EXPECTED_REPOSITORY"
readonly LINK_FILE=source-control.yaml
readonly DEFAULT_HOME=docs/conventions

touched() {
  local path
  while IFS= read -r -d '' path; do
    case "/$path" in
      /AGENTS.md | /CLAUDE.md | /"$AUTOMATION_FILE" | */"$LINK_FILE")
        echo true
        return 0
        ;;
      *) ;;
    esac
  done <"$1"
  echo false
}

fail() {
  print_error_annotation \
    "$1" \
    "Without that link the shared comment policy and the other shared rules stop applying here." \
    "Fix: set \`conventions.standardsRepository\` to \`$EXPECTED_REPOSITORY\` in $AUTOMATION_FILE, or keep the line \`$LINK\`, written exactly so and once, in $DEFAULT_HOME/$LINK_FILE (and in $LINK_FILE of the convention home when AGENTS.md or CLAUDE.md names another folder)." \
    "To add to or tighten the comment policy, use \`conventions.commentPolicy\` in $AUTOMATION_FILE or comment-policy.yaml beside $LINK_FILE. To leave the shared policy, first remove this repository from targets in distribution/sync-manifest.yml in $EXPECTED_REPOSITORY." \
    "Not a fix: turning this check off, or copying the policy here."
  exit 1
}

check_automation() {
  local file="$1/$AUTOMATION_FILE" bom=$'\xef\xbb\xbf' result status value
  automation_matched=0
  if [[ ! -e "$file" && ! -L "$file" ]]; then
    return 0
  fi
  if [[ -L "$file" || ! -f "$file" ]]; then
    fail "$AUTOMATION_FILE is not a regular file, so this repository no longer names $EXPECTED_REPOSITORY."
  fi
  if ! result="$(
    sed "1s/^$bom//" "$file" | jq -rs --arg expected "$EXPECTED_REPOSITORY" '
      if length != 1 or (.[0] | type) != "object" then
        "invalid-json"
      elif (.[0] | has("conventions") | not) then
        "absent"
      elif (.[0].conventions | type) != "object" then
        "invalid-conventions"
      elif (.[0].conventions | has("standardsRepository") | not) then
        "absent"
      elif (.[0].conventions.standardsRepository | type) != "string" then
        "invalid-type"
      elif .[0].conventions.standardsRepository == $expected then
        "match"
      elif (.[0].conventions.standardsRepository | test("^\\s*$")) then
        "invalid-empty"
      else
        "mismatch\t" + (.[0].conventions.standardsRepository | gsub("[\\r\\n]"; " "))
      end
    ' 2>/dev/null
  )"; then
    fail "$AUTOMATION_FILE is not one valid JSON object, so this repository cannot be verified to name $EXPECTED_REPOSITORY."
  fi
  status="${result%%$'\t'*}"
  value="${result#*$'\t'}"
  case "$status" in
    absent) return 0 ;;
    match)
      echo "$AUTOMATION_FILE#conventions.standardsRepository names $EXPECTED_REPOSITORY."
      automation_matched=1
      return 0
      ;;
    invalid-json)
      fail "$AUTOMATION_FILE is not one valid JSON object, so this repository cannot be verified to name $EXPECTED_REPOSITORY."
      ;;
    invalid-conventions)
      fail "$AUTOMATION_FILE#conventions is not a JSON object, so this repository cannot be verified to name $EXPECTED_REPOSITORY."
      ;;
    invalid-type | invalid-empty)
      fail "$AUTOMATION_FILE#conventions.standardsRepository must be the string \"$EXPECTED_REPOSITORY\"."
      ;;
    mismatch)
      fail "$AUTOMATION_FILE#conventions.standardsRepository names $value, not $EXPECTED_REPOSITORY."
      ;;
    *)
      fail "$AUTOMATION_FILE could not be checked for $EXPECTED_REPOSITORY."
      ;;
  esac
}

check_file() {
  local tree="$1" home="$2" file="$2/$LINK_FILE" count
  if [[ -L "$tree/$file" || ! -f "$tree/$file" ||
    "$(cd "$tree/$home" && pwd -P)" != "$(cd "$tree" && pwd -P)/$home" ]]; then
    fail "$file is missing, or is not a regular file in a regular folder, and $AUTOMATION_FILE#conventions.standardsRepository does not name $EXPECTED_REPOSITORY."
  fi
  count="$(LC_ALL=C grep -acE "^[\"']?standards_repository[\"']?[[:space:]]*:" "$tree/$file" || true)"
  if [[ "$count" != 1 ]] ||
    ! LC_ALL=C grep -aqE "^$LINK([[:space:]]+#.*|[[:space:]]*)\$" "$tree/$file"; then
    fail "$file no longer names $EXPECTED_REPOSITORY as its standards_repository (and $AUTOMATION_FILE#conventions.standardsRepository does not name $EXPECTED_REPOSITORY)."
  fi
  echo "$file names $EXPECTED_REPOSITORY."
}

check() {
  local tree="$1" resolver home name status=0 automation_matched=0
  for name in AGENTS.md CLAUDE.md; do
    if [[ -L "$tree/$name" && ! "$(readlink "$tree/$name")" =~ ^(\./)?(AGENTS|CLAUDE)\.md$ ]]; then
      fail "$name is a symbolic link to a file that this check does not follow, and that file can name another convention home."
    fi
  done
  check_automation "$tree"
  if ((automation_matched == 1)); then
    return 0
  fi
  resolver="${STANDARDS_ROOT:?STANDARDS_ROOT is required}/components/lefthook/comment-lint/resolve-convention-home.sh"
  if [[ ! -f "$resolver" ]]; then
    echo "::error::resolve-convention-home.sh is missing under $STANDARDS_ROOT, so the link to standards cannot be checked"
    exit 1
  fi
  home="$(bash "$resolver" --root "$tree" 2>/dev/null)" || status=$?
  case "$status" in
    0) ;;
    1 | 4) home="$DEFAULT_HOME" ;;
    *) fail "The convention home that AGENTS.md or CLAUDE.md names is not valid, or has no $LINK_FILE, so this repository no longer names $EXPECTED_REPOSITORY." ;;
  esac
  check_file "$tree" "$DEFAULT_HOME"
  [[ "$home" == "$DEFAULT_HOME" ]] || check_file "$tree" "$home"
}

case "${1:-}:$#" in
  touched:2) touched "$2" ;;
  check:2) check "$2" ;;
  -h:1 | --help:1) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
