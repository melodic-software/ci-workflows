#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --map 'files=FILES=' \
    --map 'builtin-schema=BUILTIN=' \
    --map 'schemafile=SCHEMAFILE=' \
    --map 'no-cache=NO_CACHE=false' \
    --map 'output-format=OUTPUT_FORMAT=' \
    --map 'default-filetype=DEFAULT_FILETYPE=')"
  eval "$_merged_opts"
fi

FILES="${FILES:-}"
BUILTIN="${BUILTIN:-}"
SCHEMAFILE="${SCHEMAFILE:-}"
NO_CACHE="${NO_CACHE:-false}"
OUTPUT_FORMAT="${OUTPUT_FORMAT:-}"
DEFAULT_FILETYPE="${DEFAULT_FILETYPE:-}"
: "${VERSION:?}"

if [[ -z "${FILES// /}" ]]; then
  echo '::error::files is required.'
  exit 1
fi
if [[ -n "${BUILTIN// /}" && -n "${SCHEMAFILE// /}" ]]; then
  echo '::error::Set only one of builtin-schema or schemafile, not both.'
  exit 1
fi
if [[ -z "${BUILTIN// /}" && -z "${SCHEMAFILE// /}" ]]; then
  echo '::error::Set one of builtin-schema or schemafile.'
  exit 1
fi

args=()
if [[ -n "${BUILTIN// /}" ]]; then args+=(--builtin-schema "$BUILTIN"); fi
if [[ -n "${SCHEMAFILE// /}" ]]; then args+=(--schemafile "$SCHEMAFILE"); fi
if [[ "$NO_CACHE" == "true" ]]; then args+=(--no-cache); fi
if [[ -n "${OUTPUT_FORMAT// /}" ]]; then args+=(--output-format "$OUTPUT_FORMAT"); fi
if [[ -n "${DEFAULT_FILETYPE// /}" ]]; then args+=(--default-filetype "$DEFAULT_FILETYPE"); fi

patterns=()
read -r -d '' -a patterns <<<"$FILES" || true
targets=()
for pattern in "${patterns[@]}"; do
  mapfile -t matched < <(compgen -G "$pattern" || true)
  targets+=("${matched[@]}")
done
if [[ ${#targets[@]} -eq 0 ]]; then
  echo "::error::files expanded to no existing paths: ${FILES}"
  exit 1
fi

uvx "check-jsonschema@${VERSION}" "${args[@]}" "${targets[@]}"
