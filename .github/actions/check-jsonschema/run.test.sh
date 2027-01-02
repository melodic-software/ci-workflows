#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

script_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(dirname -- "$(dirname -- "$(dirname -- "$script_dir")")")"
expected_schema="${repo_root}/schemas/v1/automation.schema.json"
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT

shim_dir="$tmp_dir/bin"
args_log="$tmp_dir/args.txt"
install_log="$tmp_dir/install.txt"
mkdir -p "$shim_dir"

cat >"$shim_dir/uv" <<'SHIM'
#!/usr/bin/env bash
if [[ "$1" == pip ]]; then
  printf '%s %s\n' "${UV_OFFLINE:-0}" "$*" >>"$INSTALL_LOG"
  [[ "${NEEDS_NETWORK:-}" != true || "${UV_OFFLINE:-0}" == 0 ]] || exit 1
  exit "${INSTALL_STATUS:-0}"
fi
venv="${!#}"
mkdir -p "$venv/bin"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >"$ARGS_LOG"\nexit "${TOOL_STATUS:-0}"\n' >"$venv/bin/check-jsonschema"
chmod +x "$venv/bin/check-jsonschema"
SHIM
chmod +x "$shim_dir/uv"

clean_env=(env -i PATH="$shim_dir:$PATH" RUNNER_TEMP="$tmp_dir" ARGS_LOG="$args_log" INSTALL_LOG="$install_log")

target_file="$tmp_dir/automation.json"
printf '{}\n' >"$target_file"

failures=0
assert_args() {
  local name="$1" expected="$2"
  shift 2
  : >"$args_log"
  local rc=0
  "${clean_env[@]}" "$@" bash "$script_dir/run.sh" >/dev/null 2>&1 || rc=$?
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
  "--schemafile ${expected_schema} ${target_file}" \
  FILES="$target_file"

assert_args "transparently maps canonical raw.githubusercontent.com automation schema URL to bundled file" \
  "--schemafile ${expected_schema} ${target_file}" \
  FILES="$target_file" \
  SCHEMAFILE="https://raw.githubusercontent.com/melodic-software/ci-workflows/main/schemas/v1/automation.schema.json"

assert_args "preserves builtin-schema without conflict" \
  "--builtin-schema vendor.dependabot ${target_file}" \
  FILES="$target_file" \
  BUILTIN="vendor.dependabot"

assert_args "passes through non-canonical schemafile URLs unchanged" \
  "--schemafile https://example.test/custom.schema.json ${target_file}" \
  FILES="$target_file" \
  SCHEMAFILE="https://example.test/custom.schema.json"

if "${clean_env[@]}" FILES="$target_file" BUILTIN="vendor.dependabot" SCHEMAFILE="custom.json" \
  bash "$script_dir/run.sh" >/dev/null 2>&1; then
  echo "FAIL mutually exclusive builtin-schema and schemafile must fail"
  failures=$((failures + 1))
else
  echo "ok mutually exclusive builtin-schema and schemafile fails closed"
fi

: >"$install_log"
"${clean_env[@]}" FILES="$target_file" bash "$script_dir/run.sh" >/dev/null 2>&1
if [[ "$(cat "$install_log")" == *" --require-hashes --requirement $script_dir/requirements.txt" ]]; then
  echo "ok installs the lock file with its hashes"
else
  echo "FAIL installs the lock file with its hashes: uv got '$(cat "$install_log")'"
  failures=$((failures + 1))
fi

expect_installs() {
  local name="$1" expected="$2" got
  shift 2
  : >"$install_log"
  "${clean_env[@]}" "$@" FILES="$target_file" bash "$script_dir/run.sh" >/dev/null 2>&1
  got="$(sed 's/^1 .*/offline/; s/^0 .*/online/' "$install_log" | paste -sd ' ')"
  if [[ "$got" == "$expected" ]]; then
    echo "ok $name"
  else
    echo "FAIL $name: got '$got', expected '$expected'"
    failures=$((failures + 1))
  fi
}
expect_installs "packages in the cache need no network, however old the cache is" "offline"
expect_installs "packages that are not in the cache are downloaded" "offline online" NEEDS_NETWORK=true

: >"$args_log"
rc=0
output="$("${clean_env[@]}" FILES="$target_file" INSTALL_STATUS=1 bash "$script_dir/run.sh" 2>&1)" || rc=$?
if [[ "$rc" == 1 && "$output" == *"::error::check-jsonschema: "* && ! -s "$args_log" ]]; then
  echo "ok a failed install stops before the tool runs and names it"
else
  echo "FAIL a failed install stops before the tool runs and names it: exited $rc ($output)"
  failures=$((failures + 1))
fi

rc=0
"${clean_env[@]}" FILES="$target_file" TOOL_STATUS=3 bash "$script_dir/run.sh" >/dev/null 2>&1 || rc=$?
leftovers="$(find "$tmp_dir" -maxdepth 1 -name 'check-jsonschema.*')"
if [[ "$rc" == 3 && -z "$leftovers" ]]; then
  echo "ok keeps the exit code of the tool and removes its environment"
else
  echo "FAIL keeps the exit code of the tool and removes its environment: exited $rc, left '$leftovers'"
  failures=$((failures + 1))
fi

if [[ "$failures" -gt 0 ]]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all check-jsonschema cases passed"
