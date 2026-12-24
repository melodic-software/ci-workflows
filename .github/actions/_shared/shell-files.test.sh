#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

if [[ -z ${REAL_STANDARDS_ROOT:-} ]]; then
  echo "REAL_STANDARDS_ROOT unset: skipped the comparison with standards."
  exit 0
fi

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=shell-files.sh
source "$here/shell-files.sh"
owner="$REAL_STANDARDS_ROOT/components/lefthook/lib/shell-files.sh"
# shellcheck source=/dev/null
source "$owner"

mapfile -t patterns < <(sed -n 's/^\([a-z_]*\)=.*/\1/p' "$owner")
if ((${#patterns[@]} == 0)); then
  echo "FAIL: found no pattern in $owner. Fix: read the patterns the way that file now declares them. Not a fix: removing this test." >&2
  exit 1
fi
status=0
for pattern in "${patterns[@]}"; do
  copy="${pattern^^}"
  [[ "${!copy:-}" == "${!pattern}" ]] && continue
  status=1
  echo "FAIL: $copy in .github/actions/_shared/shell-files.sh is '${!copy:-}', but $pattern in components/lefthook/lib/shell-files.sh of melodic-software/standards is '${!pattern}'. Fix: make both equal, so that hooks and CI check the same files. Not a fix: removing this test." >&2
done
((status != 0)) || echo "PASS: ${#patterns[@]} shell file patterns equal those of standards."
exit "$status"
