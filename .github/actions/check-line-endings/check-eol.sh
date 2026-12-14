#!/usr/bin/env bash
set -euo pipefail

read -r -d '' -a paths <<<"${PATHS:-.}" || true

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
done < <(git ls-files -z --eol -- "${paths[@]}")

if [[ "${#drifted[@]}" -eq 0 ]]; then
  echo "Index EOL clean — no stale blobs."
  exit 0
fi

echo "::error::Index-level EOL drift. Fix locally: 'git add --renormalize . && git commit'. Drifted files:"
printf '%s\n' "${drifted[@]}"
exit 1
