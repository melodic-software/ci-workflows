#!/usr/bin/env bash
set -euo pipefail

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
runtime_root="${RUNNER_TEMP:-/tmp}/ci-workflows"
bin_dir="$runtime_root/bin"
venv="$runtime_root/venv-check-jsonschema"

install -d -m 0755 -- "$bin_dir"
bash "$action_dir/create-venv.sh" "$venv"
ln -sfn -- "$venv/bin/check-jsonschema" "$bin_dir/check-jsonschema"
[[ -z "${GITHUB_PATH:-}" ]] || printf '%s\n' "$bin_dir" >>"$GITHUB_PATH"
