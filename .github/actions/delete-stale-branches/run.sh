#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${STAGE:-}" == "delete" && -n "${LEDGER_PATH:-}" ]]; then
  : >"$LEDGER_PATH"
fi
node "$here/cleanup.mjs"
