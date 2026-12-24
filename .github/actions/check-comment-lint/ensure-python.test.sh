#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
failures=0

make_python() {
  mkdir -p "$1"
  printf '#!/usr/bin/env bash\nexit %s\n' "$2" >"$1/python3"
  chmod +x "$1/python3"
}

expect() {
  local name="$1" path_dir="$2" fallback_dirs="$3" want_output="$4" want_path="$5" output added
  : >"$tmp/output"
  : >"$tmp/path"
  env -u RUNNER_TOOL_CACHE -u XDG_DATA_HOME \
    PATH="$path_dir:/usr/bin:/bin" HOME="$tmp/home" RUNNER_TEMP="$tmp" \
    GITHUB_WORKSPACE="$tmp/workspace" GITHUB_OUTPUT="$tmp/output" GITHUB_PATH="$tmp/path" \
    ENSURE_PYTHON_FALLBACK_DIRS="$fallback_dirs" \
    bash "$here/ensure-python.sh"
  output="$(<"$tmp/output")"
  added="$(<"$tmp/path")"
  if [[ "$output" != "$want_output" || "$added" != "$want_path" ]]; then
    echo "FAIL: $name: output '$output', want '$want_output'; path '$added', want '$want_path'" >&2
    failures=$((failures + 1))
  fi
}

make_python "$tmp/good" 0
make_python "$tmp/old" 1
make_python "$tmp/workspace/bin" 0
make_python "$tmp/home/.local/share/uv/python/3.13/bin" 1

expect "a usable python3 on PATH" "$tmp/good" "" needs-setup=false ""
expect "a usable python3 in a fallback folder" "$tmp/old" "$tmp/old:$tmp/good" needs-setup=false "$tmp/good"
expect "no usable python3" "$tmp/old" "$tmp/old:$tmp/missing" needs-setup=true ""
expect "a python3 of the checked repository" "$tmp/workspace/bin" "" needs-setup=true ""
expect "no fallback folder" "$tmp/old" "" needs-setup=true ""
make_python "$tmp/home/.local/share/uv/python/3.13/bin" 0
expect "a usable python3 that uv installed" "$tmp/old" "" needs-setup=false \
  "$tmp/home/.local/share/uv/python/3.13/bin"

((failures == 0)) || exit 1
echo "ensure-python tests passed"
