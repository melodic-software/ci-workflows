#!/usr/bin/env bash
set -euo pipefail

venv="${1:?}"
requirements="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/requirements.txt"
pinned=(--only-binary=:all: --require-hashes --requirement "$requirements")

stop() {
  echo "::error::check-jsonschema: its packages could not be installed with the hashes in $requirements. Fix: if a download failed, run the job again. If a hash does not match, find out why the package changed before you renew the file. Not a fix: removing a hash."
  exit 1
}

cd -- "$(dirname -- "$venv")"
if command -v uv >/dev/null 2>&1; then
  uv venv --quiet --clear --no-config --no-project --python "${UV_PYTHON:->=3.11}" "$venv" || stop
  install=(uv pip install --quiet --no-config --python "$venv/bin/python" "${pinned[@]}")
  UV_OFFLINE=1 "${install[@]}" 2>/dev/null || "${install[@]}" || stop
else
  python3 -I -m venv --clear "$venv" || stop
  "$venv/bin/python" -I -m pip install --quiet --disable-pip-version-check "${pinned[@]}" || stop
fi
