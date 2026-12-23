#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Keep a sync target linked to the shared policy of melodic-software/standards.

One line in source-control.yaml makes the shared policy apply:
standards_repository: melodic-software/standards. The comment policy reads the
file in the convention home that AGENTS.md or CLAUDE.md names. The review, the
Dependabot merge and the version bump always read the one in docs/conventions.
Without another convention home these are the same file.

Usage: standards-link.sh touched <paths-file>
       standards-link.sh check <tree>

  touched  print true when the NUL-separated <paths-file> names a file that can
           change the link, else false
  check    exit 1 unless the working tree <tree> holds the link. Needs
           STANDARDS_ROOT, a checkout of melodic-software/standards.
EOF
}

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$here/lib.sh"

readonly LINK='standards_repository: melodic-software/standards'
readonly LINK_FILE=source-control.yaml
readonly DEFAULT_HOME=docs/conventions

touched() {
  local path
  while IFS= read -r -d '' path; do
    case "/$path" in
      /AGENTS.md | /CLAUDE.md | */"$LINK_FILE")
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
    "Without that line the shared comment policy and the other shared rules stop applying here." \
    "Fix: keep the line \`$LINK\`, written exactly so and once, in $DEFAULT_HOME/$LINK_FILE, and also in $LINK_FILE of the convention home when AGENTS.md or CLAUDE.md names another folder." \
    "To add to or tighten the comment policy, use comment-policy.yaml beside it. To leave the shared policy, first remove this repository from targets in distribution/sync-manifest.yml in melodic-software/standards." \
    "Not a fix: turning this check off, or copying the policy here."
  exit 1
}

check_file() {
  local tree="$1" home="$2" file="$2/$LINK_FILE" count
  if [[ -L "$tree/$file" || ! -f "$tree/$file" ||
    "$(cd "$tree/$home" && pwd -P)" != "$(cd "$tree" && pwd -P)/$home" ]]; then
    fail "$file is missing, or is not a regular file in a regular folder, so this repository no longer names melodic-software/standards."
  fi
  count="$(LC_ALL=C grep -acE "^[\"']?standards_repository[\"']?[[:space:]]*:" "$tree/$file" || true)"
  if [[ "$count" != 1 ]] ||
    ! LC_ALL=C grep -aqE "^$LINK([[:space:]]+#.*|[[:space:]]*)\$" "$tree/$file"; then
    fail "$file no longer names melodic-software/standards as its standards_repository."
  fi
  echo "$file names melodic-software/standards."
}

check() {
  local tree="$1" resolver home name status=0
  resolver="${STANDARDS_ROOT:?STANDARDS_ROOT is required}/components/lefthook/comment-lint/resolve-convention-home.sh"
  if [[ ! -f "$resolver" ]]; then
    echo "::error::resolve-convention-home.sh is missing under $STANDARDS_ROOT, so the link to standards cannot be checked"
    exit 1
  fi
  for name in AGENTS.md CLAUDE.md; do
    if [[ -L "$tree/$name" && ! "$(readlink "$tree/$name")" =~ ^(\./)?(AGENTS|CLAUDE)\.md$ ]]; then
      fail "$name is a symbolic link to a file that this check does not follow, and that file can name another convention home."
    fi
  done
  home="$(bash "$resolver" --root "$tree" 2>/dev/null)" || status=$?
  case "$status" in
    0) ;;
    1 | 4) home="$DEFAULT_HOME" ;;
    *) fail "The convention home that AGENTS.md or CLAUDE.md names is not valid, or has no $LINK_FILE, so this repository no longer names melodic-software/standards." ;;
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
