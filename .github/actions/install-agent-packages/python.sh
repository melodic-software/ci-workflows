#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=isolation.sh
source "$here/isolation.sh"

limit=180

command -v uv >/dev/null 2>&1 ||
  stop "uv is not available on PATH to install locked Python packages."

lock_problem=$(node "$here/python-lock.mjs" export "$home")
[[ -z $lock_problem ]] || stop "$lock_problem"

if [[ ! -f "$home/manifest.tsv" ]]; then
  echo "The repository tracks no non-empty uv.lock, so no Python packages are installed."
  exit 0
fi

agent="$RUNNER_TEMP/agent-python"
mkdir -p "$home/venvs" "$home/cache"

primary_venv=""
while IFS=$'\t' read -r idx dir req_path; do
  [[ -n "$req_path" ]] || continue
  venv_stage="$home/venvs/venv-$idx"
  venv_final="$agent/venv-$idx"
  isolate "$limit" --bind "$home/venvs" "$home/venvs" --bind "$home/cache" "$home/cache"
  status=0
  (
    cd "$home" &&
      "${isolated[@]}" env UV_CACHE_DIR="$home/cache" \
        uv venv --quiet --no-config --no-project "$venv_stage" &&
      "${isolated[@]}" env UV_CACHE_DIR="$home/cache" \
        uv pip install --quiet --no-config --only-binary=:all: \
        --require-hashes --no-compile-bytecode \
        --python "$venv_stage/bin/python" \
        --requirements "$req_path"
  ) >"$home/log" 2>&1 || status=$?
  cat "$home/log"
  ((status != 124)) || stop "uv pip install took longer than $limit seconds for $dir/uv.lock. Run the job again."
  ((status == 0)) || stop "uv pip install failed for $dir/uv.lock: exit code $status: $(tail -n 3 "$home/log")"
  mkdir -p "$agent"
  mv -T "$venv_stage" "$venv_final"
  if [[ "$dir" == "." || -z "$primary_venv" ]]; then
    primary_venv="$venv_final"
  fi
done <"$home/manifest.tsv"

rm -rf "$agent/cache"
mv -T "$home/cache" "$agent/cache"

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'UV_CACHE_DIR=%s\n' "$agent/cache" >>"$GITHUB_ENV"
  if [[ -n "$primary_venv" ]]; then
    printf 'VIRTUAL_ENV=%s\n' "$primary_venv" >>"$GITHUB_ENV"
  fi
fi
if [[ -n "${GITHUB_PATH:-}" && -n "$primary_venv" ]]; then
  printf '%s\n' "$primary_venv/bin" >>"$GITHUB_PATH"
fi
