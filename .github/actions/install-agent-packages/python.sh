#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=isolation.sh
source "$here/isolation.sh"

limit=180
deadline=$((SECONDS + limit))

remaining_budget() {
  local left=$((deadline - SECONDS))
  ((left > 0)) || fail_clean "python package staging exceeded total budget of ${limit} seconds. Run the job again."
  printf '%s\n' "$left"
}

command -v uv >/dev/null 2>&1 ||
  stop "uv is not available on PATH to install locked Python packages."

[[ -n "${UV_PYTHON:-}" ]] ||
  stop "UV_PYTHON is not set; setup-uv must pin the Python release before installing locked packages."

lock_problem=$(node "$here/python-lock.mjs" export "$home")
[[ -z $lock_problem ]] || stop "$lock_problem"

if [[ ! -f "$home/manifest.tsv" ]]; then
  echo "The repository tracks no non-empty uv.lock, so no Python packages are installed."
  exit 0
fi

agent="$RUNNER_TEMP/agent-python"
mkdir -p "$home/venvs" "$home/cache"

fail_clean() {
  rm -rf "$agent"
  stop "$1"
}

uv_env=(env UV_CACHE_DIR="$home/cache" UV_PYTHON="$UV_PYTHON")
if [[ -n "${UV_PYTHON_INSTALL_DIR:-}" ]]; then
  uv_env+=(UV_PYTHON_INSTALL_DIR="$UV_PYTHON_INSTALL_DIR")
fi

primary_venv=""
while IFS=$'\t' read -r idx dir req_path; do
  [[ -n "$req_path" ]] || continue
  venv_stage="$home/venvs/venv-$idx"
  venv_final="$agent/venv-$idx"
  mkdir -p "$venv_stage" "$venv_final"
  budget="$(remaining_budget)"
  isolate "$budget" --bind "$venv_stage" "$venv_final" --bind "$home/cache" "$home/cache"
  status=0
  (
    cd "$home" &&
      "${isolated[@]}" "${uv_env[@]}" \
        uv venv --quiet --no-config --no-project --python "$UV_PYTHON" "$venv_final"
  ) >"$home/log" 2>&1 || status=$?
  cat "$home/log"
  ((status != 124)) || fail_clean "uv venv took longer than $limit seconds for $dir/uv.lock. Run the job again."
  ((status == 0)) || fail_clean "uv venv failed for $dir/uv.lock: exit code $status: $(tail -n 3 "$home/log")"

  budget="$(remaining_budget)"
  isolate "$budget" --bind "$venv_stage" "$venv_final" --bind "$home/cache" "$home/cache"
  status=0
  (
    cd "$home" &&
      "${isolated[@]}" "${uv_env[@]}" \
        uv pip install --quiet --no-config --no-sources \
        --default-index https://pypi.org/simple \
        --only-binary=:all: --require-hashes --no-compile-bytecode \
        --python "$venv_final/bin/python" \
        --requirements "$req_path"
  ) >"$home/log" 2>&1 || status=$?
  cat "$home/log"
  ((status != 124)) || fail_clean "uv pip install took longer than $limit seconds for $dir/uv.lock. Run the job again."
  ((status == 0)) || fail_clean "uv pip install failed for $dir/uv.lock: exit code $status: $(tail -n 3 "$home/log")"

  rmdir "$venv_final"
  mv -T "$venv_stage" "$venv_final"
  if [[ "$dir" == "." || -z "$primary_venv" ]]; then
    primary_venv="$venv_final"
  fi
done <"$home/manifest.tsv"

rm -rf "$agent/cache"
mv -T "$home/cache" "$agent/cache"

if [[ -n "$primary_venv" ]]; then
  mkdir -p "$agent/bin"
  for shim in python python3; do
    cat >"$agent/bin/$shim" <<EOF
#!/usr/bin/env bash
exec '${primary_venv}/bin/python' "\$@"
EOF
    chmod 0755 "$agent/bin/$shim"
  done
  cat >"$agent/bin/pytest" <<EOF
#!/usr/bin/env bash
exec '${primary_venv}/bin/python' -m pytest "\$@"
EOF
  chmod 0755 "$agent/bin/pytest"
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'UV_CACHE_DIR=%s\n' "$agent/cache" >>"$GITHUB_ENV"
fi
if [[ -n "${GITHUB_PATH:-}" && -n "$primary_venv" ]]; then
  printf '%s\n' "$agent/bin" >>"$GITHUB_PATH"
fi
