#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --map 'paths=PATHS=.' \
    --map 'config=CONFIG=_typos.toml' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'exclude=EXCLUDE=' \
    --map 'hidden=HIDDEN=false' \
    --map 'format=FORMAT=' \
    --map 'report-path=REPORT_PATH=' \
    --map 'annotations=ANNOTATIONS=true')"
  eval "$_merged_opts"
fi
PATHS="${PATHS:-.}"
CONFIG="${CONFIG:?}"
EXCLUDE="${EXCLUDE:-}"
HIDDEN="${HIDDEN:-false}"
FORMAT="${FORMAT:-}"
REPORT_PATH="${REPORT_PATH:-}"
ANNOTATIONS="${ANNOTATIONS:-true}"

if [[ $CONFIG == _typos.toml ]]; then
  checkout="$(bash "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/checkout.sh")" || exit 2
  if [[ ! -f $checkout/_typos.toml ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no _typos.toml" >&2
    exit 2
  fi
  CONFIG="$checkout/_typos.toml"
elif [[ ! -e $CONFIG && ! -L $CONFIG ]]; then
  echo "::error::config file not found: $CONFIG. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out. Not a fix: an empty file at that path." >&2
  exit 2
fi
echo "typos: config $CONFIG"

args=(--config "$CONFIG")
set -f
for e in $EXCLUDE; do args+=(--exclude "$e"); done
set +f
if [[ "$HIDDEN" == "true" ]]; then args+=(--hidden --exclude '.git/'); fi
listed_paths=()
# read hits EOF without the '' (NUL) delimiter and returns nonzero, hence `|| true`
# (https://www.gnu.org/software/bash/manual/html_node/Bash-Builtins.html#index-read).
read -r -d '' -a listed_paths <<<"$PATHS" || true
paths=()
for listed_path in "${listed_paths[@]}"; do
  if [[ -e "$listed_path" ]]; then
    paths+=("$listed_path")
  else
    echo "::notice::typos: '$listed_path' does not exist in this checkout, so typos skips it."
  fi
done
if [[ "${#paths[@]}" -eq 0 ]]; then
  echo "::error::typos: none of its paths (${listed_paths[*]}) exists in this checkout, so nothing would be spell-checked. Fix: name a file or folder that exists, or '.' for the whole repository, in checks.runChecks.typosPaths of automation.json, or in the 'paths' option where a workflow or action calls typos itself. Not a fix: turning typos off or adding an exclusion." >&2
  exit 2
fi
if [[ "$ANNOTATIONS" == "true" ]]; then
  typos "${args[@]}" --format json "${paths[@]}" 2>/dev/null |
    jq -r 'select(.type == "typo")
        | "::warning file=\(.path),line=\(.line_num),col=\(.byte_offset + 1)::\"\(.typo)\" should be \"\(.corrections | join("\", \""))\"."' ||
    true
fi
if [[ -n "${FORMAT// /}" ]]; then args+=(--format "$FORMAT"); fi
if [[ -n "${REPORT_PATH// /}" ]]; then
  typos "${args[@]}" "${paths[@]}" >"$REPORT_PATH"
else
  typos "${args[@]}" "${paths[@]}"
fi
