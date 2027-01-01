#!/usr/bin/env bash
set -euo pipefail

: "${STAGE?}" "${LEG_ID?}" "${FAILURE_CLASS?}"

case "${SOFT_FAIL:-}:$FAILURE_CLASS" in
  true:*)
    echo "::warning::stage=$STAGE class=$FAILURE_CLASS (unit=$LEG_ID, advisory soft-fail)"
    exit 0
    ;;
  limit:rate-limit | limit:credit-stop)
    echo "::warning::stage=$STAGE class=$FAILURE_CLASS (unit=$LEG_ID): a usage or credit limit refused this stage. The review waits for quota."
    exit 0
    ;;
  *) ;;
esac
echo "::error::stage=$STAGE class=$FAILURE_CLASS (unit=$LEG_ID). Rule: an agent stage must succeed or hand off. Fix: open the logs of the steps 'Invoke headless agent adapter' and 'Normalize agent stage outputs' in this job and correct the cause they report; after a usage limit or an outage, re-run the job once it is over. Not a fix: setting soft-fail."
exit 1
