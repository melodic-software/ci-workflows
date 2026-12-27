#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly here attempts=3 wait_seconds=2
repository="$(jq -er .repository "$here/token-broker-rules.json")"
commit="$(jq -er .sourceCommit "$here/token-broker-rules.json")"
rules="$(mktemp -d)"
trap 'rm -rf -- "${rules:?}"' EXIT

git -C "$rules" init --quiet
git -C "$rules" sparse-checkout set packages/automation-core/src/shared
for ((attempt = 1; ; attempt++)); do
  git -C "$rules" fetch --quiet --depth 1 "$repository" "$commit" && break
  if ((attempt == attempts)); then
    echo "Commit $commit of $repository could not be downloaded." >&2
    exit 1
  fi
  sleep "$wait_seconds"
done
git -C "$rules" checkout --quiet --detach FETCH_HEAD

RULES_DIRECTORY="$rules" node "$here/load-config-as-token-broker.mjs"
