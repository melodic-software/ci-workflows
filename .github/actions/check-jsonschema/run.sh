#!/usr/bin/env bash
set -euo pipefail

_action_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
_repo_root="$(dirname -- "$(dirname -- "$(dirname -- "$_action_dir")")")"
_bundled_automation_schema="${_repo_root}/schemas/v1/automation.schema.json"
_canonical_automation_schema_url="https://raw.githubusercontent.com/melodic-software/ci-workflows/main/schemas/v1/automation.schema.json"

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _merged_opts="$(node "$_action_dir/../../scripts/merge-action-options.mts" --shell \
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

if [[ -z "${FILES// /}" ]]; then
  echo '::error::files is required.'
  exit 1
fi
if [[ -n "${BUILTIN// /}" && -n "${SCHEMAFILE// /}" ]]; then
  echo '::error::Set only one of builtin-schema or schemafile, not both.'
  exit 1
fi
if [[ -z "${BUILTIN// /}" && -z "${SCHEMAFILE// /}" ]]; then
  SCHEMAFILE="$_bundled_automation_schema"
elif [[ "$SCHEMAFILE" == "$_canonical_automation_schema_url" ]]; then
  SCHEMAFILE="$_bundled_automation_schema"
fi
if [[ "$SCHEMAFILE" == "$_bundled_automation_schema" && ! -f "$_bundled_automation_schema" ]]; then
  echo "::error::Bundled automation schema not found at ${_bundled_automation_schema}"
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

venv="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/check-jsonschema.XXXXXX")"
trap 'rm -rf -- "$venv"' EXIT
bash "$_action_dir/create-venv.sh" "$venv"
"$venv/bin/check-jsonschema" "${args[@]}" "${targets[@]}"
