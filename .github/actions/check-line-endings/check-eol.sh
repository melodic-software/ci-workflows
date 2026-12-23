#!/usr/bin/env bash
set -euo pipefail

read -r -d '' -a paths <<<"${PATHS:-.}" || true

listing="$(mktemp)"
trap 'rm -f -- "$listing"' EXIT
git ls-files -z --eol -- "${paths[@]}" >"$listing" || {
  echo "::error::check-line-endings: git could not list these paths, so nothing was checked: ${paths[*]}. Fix: correct the cause in git's message above; every path must be inside the repository. Not a fix: skipping this check."
  exit 2
}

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

if [[ "${#drifted[@]}" -eq 0 ]]; then
  echo "Index EOL clean — no stale blobs."
  exit 0
fi

echo "::error::${#drifted[@]} text file(s) are committed with CRLF line endings, but .gitattributes marks them as text, which Git stores with LF. Fix: run 'git add --renormalize -- <file>' for each file below, then commit. Not a fix: a .gitattributes change that stops marking a text file as text, or fewer paths in this check."
printf '%s\n' "${drifted[@]}"
exit 1
