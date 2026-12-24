#!/usr/bin/env bash
set -euo pipefail

: "${STAGE?}" "${LEG_ID?}" "${FAILURE_CLASS?}"

if [[ "${SOFT_FAIL:-}" == "true" ]]; then
  echo "::warning::stage=$STAGE class=$FAILURE_CLASS (unit=$LEG_ID, advisory soft-fail)"
  exit 0
fi
echo "::error::stage=$STAGE class=$FAILURE_CLASS (unit=$LEG_ID). Rule: an agent stage must succeed or hand off. Fix: open the logs of the steps 'Invoke headless agent adapter' and 'Normalize agent stage outputs' in this job and correct the cause they report; after a usage limit or an outage, re-run the job once it is over. Not a fix: setting soft-fail."
exit 1
