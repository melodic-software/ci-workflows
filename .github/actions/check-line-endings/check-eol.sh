#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

read -r -d '' -a paths <<<"${PATHS:-.}" || true

listing="$(mktemp)"
trap 'rm -f -- "$listing"' EXIT
git ls-files -z --eol -- "${paths[@]}" >"$listing" || {
  echo "::error::check-line-endings: git could not list these paths, so nothing was checked: ${paths[*]}. Fix: correct the cause in git's message above; every path must be inside the repository. Not a fix: skipping this check."
  exit 2
}

missing_rules=''
if [[ -z "$(git ls-files -- ':(top,glob)**/.gitattributes')" ]]; then
  missing_rules='this repository has no tracked .gitattributes'
else
  eol_attributes="$(git ls-files --format='%(eolattr)' -- :/)"
  [[ $'\n'"$eol_attributes" == *$'\n'text* ]] ||
    missing_rules='no tracked .gitattributes sets text, text=auto or eol for any tracked file'
fi
if [[ -n "$missing_rules" ]]; then
  echo "::error::check-line-endings: $missing_rules, so nothing was checked. Fix: if a change removed the file or its rules, undo that change. Otherwise add this repository to the components \`repository-text\` and \`editorconfig\` in distribution/sync-manifest.yml of melodic-software/standards, unless it is listed there, and merge the sync pull request that adds the file. Not a fix: copying the file by hand, or turning this check off."
  exit 2
fi

# A text file (text, text=auto, or any eol=, which sets text) is stored with LF in the index; eol=
# sets only the working-tree ending: https://git-scm.com/docs/gitattributes#_eol
drifted=()
while IFS= read -r -d '' entry; do
  meta="${entry%%$'\t'*}"
  file="${entry#*$'\t'}"
  i_eol="${meta%% *}"
  i_eol="${i_eol#i/}"
  attr="${meta#*attr/}"
  [[ "$i_eol" == crlf || "$i_eol" == mixed ]] || continue
  [[ "$attr" == text* ]] || continue
  drifted+=("$file (index=$i_eol, expected=lf)")
done <"$listing"
echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"

if [[ "${#drifted[@]}" -eq 0 ]]; then
  echo "Index EOL clean — no stale blobs."
  exit 0
fi

echo "::error::${#drifted[@]} text file(s) are committed with CRLF line endings, but .gitattributes marks them as text, which Git stores with LF. Fix: run 'git add --renormalize -- <file>' for each file below, then commit. Not a fix: a .gitattributes change that stops marking a text file as text, or fewer paths in this check."
print_names "${drifted[@]}"
exit 1
