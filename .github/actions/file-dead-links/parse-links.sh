#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
DOWNLOAD="${DOWNLOAD:-}"
DEAD_LINKS="${DEAD_LINKS:-}"
RUN_CONCLUSION="${RUN_CONCLUSION:-}"
MAX_LINKS="${MAX_LINKS:-50}"

if [[ "$DOWNLOAD" != "success" || ! -s "$DEAD_LINKS" ]]; then
  if [[ "$RUN_CONCLUSION" == "failure" ]]; then
    echo "::warning::the red link-check run left no dead-links artifact: nothing to file"
  else
    echo "the link-check run left no dead-links artifact: nothing to file"
  fi
  exit 0
fi

if ! valid="$(jq -c '
  if type != "array" then error("not an array") else . end
  | map(select((.url | type == "string" and length <= 1000 and test("^https?://[^\\s`<>]+$"))
      and (.locations | type == "array")))
  | map({url,
      status: (if (.status | type) == "number" then .status else null end),
      all: [.locations[]
        | select(type == "object" and (.path | type == "string" and test("^[^`\\r\\n]{1,200}$")))
        | {path, line: (if (.line | type) == "number" then .line else null end)}]})
  | map(select(.all | length > 0)
      | {url, status, locations: .all[:5], more_locations: ((.all | length) - 5 | if . < 0 then 0 else . end)})' "$DEAD_LINKS")"; then
  echo "::error::the dead-links artifact is not a JSON array"
  exit 1
fi

total="$(jq 'length' "$DEAD_LINKS")"
count="$(jq 'length' <<<"$valid")"
if ((count < total)); then
  echo "::warning::dropped $((total - count)) of $total malformed dead-link entries"
fi
if ((total > 0 && count == 0)); then
  echo "::warning::every dead-link entry failed the shape check: the rollup is left as it is"
  exit 0
fi

links="$(jq -c --argjson max "$MAX_LINKS" '.[:$max]' <<<"$valid")"
more=$((count > MAX_LINKS ? count - MAX_LINKS : 0))
delim="EOF_$(openssl rand -hex 16)"
{
  echo "found=true"
  echo "more=$more"
  echo "links<<$delim"
  echo "$links"
  echo "$delim"
} >>"$GITHUB_OUTPUT"
echo "handed $((count - more)) dead links to the file job ($more more over the cap)"
