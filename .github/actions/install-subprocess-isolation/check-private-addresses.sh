#!/usr/bin/env bash
set -uo pipefail

readonly PROBE_TIMEOUT_SECONDS=10
readonly INTERNET_TIMEOUT_SECONDS=30
readonly CONNECTION_REFUSED=7

failed=0
for address in "$@"; do
  status=0
  curl --silent --output /dev/null --max-time "$PROBE_TIMEOUT_SECONDS" --noproxy '*' "http://$address/" || status=$?
  echo "$address: curl exit $status"
  [[ $status == "$CONNECTION_REFUSED" ]] || failed=1
done
curl --silent --show-error --output /dev/null --max-time "$INTERNET_TIMEOUT_SECONDS" --noproxy '*' https://github.com || failed=1
exit "$failed"
