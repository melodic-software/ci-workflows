#!/usr/bin/env bash
set -uo pipefail

if [[ -z "${LANE_TOKEN:-}" ]]; then
  echo "No lane token to revoke"
  exit 0
fi

api="${GITHUB_API_URL:-https://api.github.com}"

http_status() {
  local method=$1 url=$2 code
  code=$(
    printf 'Authorization: Bearer %s\n' "$LANE_TOKEN" |
      curl -q -sS --proto '=https' --connect-timeout 10 --max-time 15 -o /dev/null -w '%{http_code}' \
        -X "$method" -H @- -H 'Accept: application/vnd.github+json' \
        -H 'X-GitHub-Api-Version: 2022-11-28' "$url"
  ) || true
  [[ $code =~ ^[0-9]{3}$ ]] || code=000
  printf '%s' "$code"
}

revoke=$(http_status DELETE "$api/installation/token")
after=$(http_status GET "$api/installation/repositories?per_page=1")
echo "DELETE /installation/token: $revoke; then GET /installation/repositories: $after"

if [[ "$revoke" != 204 ]]; then
  echo "::warning::the lane token was not revoked (DELETE $revoke); it expires within the hour"
elif [[ "$after" == 000 ]]; then
  echo "::warning::DELETE returned 204 but the read-back did not reach GitHub (GET 000), so the revoke is unconfirmed; the lane token expires within the hour"
elif [[ "$after" == 401 ]]; then
  echo "the lane token is confirmed revoked (DELETE 204, GET 401)"
else
  echo "::warning::DELETE returned 204 but the read-back was not refused (GET $after); the lane token expires within the hour"
fi
exit 0
