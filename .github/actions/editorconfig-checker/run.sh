#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"

nothing_checked() {
  echo "::error::editorconfig-checker: $1, so nothing was checked. Fix: if a change removed the file or its rules, undo that change. Otherwise add this repository to the component \`editorconfig\` in distribution/sync-manifest.yml of melodic-software/standards, unless it is listed there, and merge the sync pull request that adds the file. Not a fix: copying the file by hand, or turning this check off."
  exit 2
}

[[ -f .editorconfig ]] || nothing_checked 'this repository has no .editorconfig at its root'
# https://github.com/editorconfig-checker/editorconfig-checker/blob/v4.1.0/internal/validation/validators/validators.go
enforced_rule='^(charset[=:].|end_of_line[=:](lf|cr|crlf)$|indent_style[=:](space|tab)$|insert_final_newline[=:](true|false)$|max_line_length[=:].|trim_trailing_whitespace[=:]true$)'
LC_ALL=C awk -v enforced_rule="$enforced_rule" '
  NR == 1 { sub(/^\357\273\277/, "") }
  { line = tolower($0); sub(/[#;].*/, "", line); gsub(/[[:space:]"]/, "", line) }
  line ~ /^\[/ { in_section = 1 }
  in_section && line ~ enforced_rule && line !~ /[=:](unset|off)$/ { found = 1 }
  END { exit !found }
' .editorconfig || nothing_checked 'its root .editorconfig sets no rule that editorconfig-checker enforces'

CONFIG="${CONFIG:-.editorconfig-checker.json}"
standards_check_base "$CONFIG" .editorconfig-checker.json .editorconfig-checker.json
CONFIG="$(standards_config "$CONFIG" .editorconfig-checker.json .editorconfig-checker.json)"
args=(-config "$CONFIG")
EXCLUDE="${EXCLUDE:-}"
FORMAT="${FORMAT:-}"
PATHS="${PATHS:-}"
if [[ -n "${EXCLUDE// /}" ]]; then
  args+=(-exclude "$EXCLUDE")
fi
if [[ -n "${FORMAT// /}" ]]; then
  args+=(-format "$FORMAT")
fi
paths=()
read -r -d '' -a paths <<<"$PATHS" || true
editorconfig-checker "${args[@]}" "${paths[@]}"
