#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

script_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(dirname -- "$(dirname -- "$(dirname -- "$script_dir")")")"
expected_schema="${repo_root}/schemas/v1/automation.schema.json"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

shim_dir="$tmp_dir/bin"
args_log="$tmp_dir/uvx-args.txt"
mkdir -p "$shim_dir"

cat >"$shim_dir/uvx" <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$UVX_ARGS_LOG"
SHIM
chmod +x "$shim_dir/uvx"

target_file="$tmp_dir/automation.json"
printf '{}\n' >"$target_file"

failures=0
assert_args() {
  local name="$1" expected="$2"
  shift 2
  : >"$args_log"
  local rc=0
  env -i PATH="$shim_dir:$PATH" UVX_ARGS_LOG="$args_log" VERSION="0.40.0" \
    "$@" bash "$script_dir/run.sh" >/dev/null 2>&1 || rc=$?
  local got
  got="$(tr '\n' ' ' <"$args_log" | sed 's/ $//')"
  if [[ "$rc" != 0 ]]; then
    echo "FAIL $name: exited $rc (args: $got)"
    failures=$((failures + 1))
  elif [[ "$got" == "$expected" ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: got '$got', expected '$expected'"
    failures=$((failures + 1))
  fi
}

assert_args "defaults to bundled automation schema when builtin-schema and schemafile are omitted" \
  "check-jsonschema@0.40.0 --schemafile ${expected_schema} ${target_file}" \
  FILES="$target_file"

assert_args "transparently maps canonical raw.githubusercontent.com automation schema URL to bundled file" \
  "check-jsonschema@0.40.0 --schemafile ${expected_schema} ${target_file}" \
  FILES="$target_file" \
  SCHEMAFILE="https://raw.githubusercontent.com/melodic-software/ci-workflows/main/schemas/v1/automation.schema.json"

assert_args "preserves builtin-schema without conflict" \
  "check-jsonschema@0.40.0 --builtin-schema vendor.dependabot ${target_file}" \
  FILES="$target_file" \
  BUILTIN="vendor.dependabot"

assert_args "passes through non-canonical schemafile URLs unchanged" \
  "check-jsonschema@0.40.0 --schemafile https://example.test/custom.schema.json ${target_file}" \
  FILES="$target_file" \
  SCHEMAFILE="https://example.test/custom.schema.json"

if env -i PATH="$shim_dir:$PATH" UVX_ARGS_LOG="$args_log" VERSION="0.40.0" \
  FILES="$target_file" BUILTIN="vendor.dependabot" SCHEMAFILE="custom.json" \
  bash "$script_dir/run.sh" >/dev/null 2>&1; then
  echo "FAIL mutually exclusive builtin-schema and schemafile must fail"
  failures=$((failures + 1))
else
  echo "ok mutually exclusive builtin-schema and schemafile fails closed"
fi

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all check-jsonschema cases passed"
