#!/usr/bin/env bash
set -euo pipefail

read -r -d '' -a paths <<<"${PATHS:-.}" || true

drifted=()
while IFS= read -r -d '' entry; do
  meta="${entry%%$'\t'*}"
  file="${entry#*$'\t'}"
  i_eol="${meta%% *}"
  i_eol="${i_eol#i/}"
  attr="${meta#*attr/}"
  [[ "$i_eol" == "-text" || "$i_eol" == "none" || -z "$i_eol" ]] && continue
  want=""
  if [[ "$attr" =~ (^|[[:space:]])eol=(lf|crlf)([[:space:]]|$) ]]; then
    want="${BASH_REMATCH[2]}"
  fi
  if [[ -n "$want" && "$i_eol" != "$want" ]]; then
    drifted+=("$file (index=$i_eol, expected=$want)")
  fi
done < <(git ls-files -z --eol -- "${paths[@]}")

if [[ "${#drifted[@]}" -eq 0 ]]; then
  echo "Index EOL clean — no stale blobs."
  exit 0
fi

echo "::error::Index-level EOL drift. Fix locally: 'git add --renormalize . && git commit'. Drifted files:"
printf '%s\n' "${drifted[@]}"
exit 1
