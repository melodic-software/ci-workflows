#!/usr/bin/env bash
set -euo pipefail

requirements="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/requirements.txt"
runtime_root="${RUNNER_TEMP:-/tmp}/ci-workflows"
bin_dir="$runtime_root/bin"
venv="$runtime_root/venv-check-jsonschema"
pinned=(--only-binary=:all: --require-hashes --requirement "$requirements")

install -d -m 0755 -- "$bin_dir"
cd "$runtime_root"
if command -v uv >/dev/null 2>&1; then
  uv venv --quiet --clear --no-config --no-project --python '>=3.11' "$venv"
  uv pip install --quiet --no-config --python "$venv/bin/python" "${pinned[@]}"
else
  python3 -I -m venv --clear "$venv"
  "$venv/bin/python" -I -m pip install --quiet --disable-pip-version-check "${pinned[@]}"
fi
ln -sfn -- "$venv/bin/check-jsonschema" "$bin_dir/check-jsonschema"
[[ -z "${GITHUB_PATH:-}" ]] || printf '%s\n' "$bin_dir" >>"$GITHUB_PATH"
