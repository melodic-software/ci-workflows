#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${BUMP:?BUMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

latest=""
for delay in 0 10 30 60; do
  sleep "$delay"
  releases="$(gh api --paginate "repos/${GITHUB_REPOSITORY}/releases" \
    --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name')"
  latest="$(printf '%s\n' "$releases" |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1 || true)"
  [[ -n "$latest" ]] && break
done
if [[ -z "$latest" ]]; then
  echo "::error::The Releases list came back with no published vX.Y.Z release after 4 reads; GitHub may be degraded. Re-run later. A first release has no automatic path: publish it by hand."
  exit 1
fi
IFS=. read -r major minor patch <<<"${latest#v}"
case "$BUMP" in
  major)
    major=$((major + 1))
    minor=0
    patch=0
    ;;
  minor)
    minor=$((minor + 1))
    patch=0
    ;;
  patch)
    patch=$((patch + 1))
    ;;
  *)
    echo "::error::Unsupported bump value '${BUMP}' (expected major, minor, or patch)."
    exit 1
    ;;
esac
next="v${major}.${minor}.${patch}"
echo "next=${next}" >>"$GITHUB_OUTPUT"
echo "Next release: ${next} (from newest published release ${latest}, bump=${BUMP})"
