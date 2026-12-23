#!/usr/bin/env bash
set -euo pipefail

GLOBS="${GLOBS:-*.md}"
EXCLUDE="${EXCLUDE:-}"

usage() {
  cat <<'EOF'
Usage: check-heading-cites.sh [options]

Resolve every `file.md` "Anchor" prose cite in the durable markdown corpus
(backtick path `file.md` "Anchor" OR namespaced prose path/file.md "Anchor" when the
path contains `/`)
cited file's anchor set (headings + bold lead-ins). Anchor match is
exact OR prefix-with-delimiter-guard (cite may quote a truncated anchor; the
next character of the full anchor must be one of: space, "(", ":"). Both sides
are normalized before comparison: backticks stripped, one trailing period
stripped, leading "N. " ordinal stripped — formatting-only churn in a heading
must not break prose cites. Path resolution order: exact repo-root path, then
source-dir-relative, then unique suffix match corpus-wide.

Corpus = `git ls-files $GLOBS` (default *.md) minus the $EXCLUDE regex; both are
set by the composite action's `globs` / `exclude` inputs.

Options:
  --root <dir>           Repo root to enumerate + resolve against (default: the cwd's git toplevel).
  --corpus-file <file>   Override corpus enumeration with a newline-delimited path list (test seam).
  --help                 Show this help and exit.

Exemption markers:
  <!-- heading-cite-ignore -->        exempts cites on the NEXT line
  <!-- heading-cite-ignore-line -->   exempts cites on the SAME line

Output: one `file:line: unresolved cite → target "anchor" (reason: ...)` line
per finding (reason: no-file | no-anchor). Silent on a clean corpus.
Exit codes: 0 clean, 1 findings, 2 usage error.
EOF
}

err() { echo "ERROR: $*" >&2; }

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

main() {
  local root="" corpus_file=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --root)
        root="${2:?--root needs a path}"
        shift 2
        ;;
      --corpus-file)
        corpus_file="${2:?--corpus-file needs a path}"
        shift 2
        ;;
      --help | -h)
        usage
        return 0
        ;;
      *)
        err "unknown argument: $1"
        usage >&2
        return 2
        ;;
    esac
  done

  if [[ -z "$root" ]]; then
    root="$(git rev-parse --show-toplevel 2>/dev/null | tr -d '\r')"
    root="${root:-$PWD}"
  fi

  _CHECK_HEADING_CITES_TMPDIR="$(mktemp -d)"
  trap 'rm -rf -- "${_CHECK_HEADING_CITES_TMPDIR:-}"' EXIT

  local corpus="${corpus_file:-$_CHECK_HEADING_CITES_TMPDIR/corpus.txt}"
  if [[ -z "$corpus_file" ]]; then
    local -a glob_args=()
    set -f
    read -r -a glob_args <<<"$GLOBS"
    git -C "$root" ls-files -- "${glob_args[@]}" | tr -d '\r' |
      { if [[ -n "$EXCLUDE" ]]; then grep -vE "$EXCLUDE" || true; else cat; fi; } |
      LC_ALL=C sort -u >"$corpus"
    set +f
  fi

  (cd "$root" && awk -f "$here/check-heading-cites.awk" <"$corpus")
}

main "$@"
