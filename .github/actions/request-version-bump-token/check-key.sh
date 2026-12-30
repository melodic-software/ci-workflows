#!/usr/bin/env bash
set -euo pipefail

: "${HAS_CLIENT_ID:?}" "${HAS_PRIVATE_KEY:?}"

missing=""
if [[ "$HAS_PRIVATE_KEY" != "true" ]]; then
  missing="private key"
elif [[ "$HAS_CLIENT_ID" != "true" ]]; then
  missing="client ID"
fi
if [[ -z "$missing" ]]; then
  exit 0
fi
printf '::error::This job got no %s of a GitHub App, so it changed no pull request. Fix: pass the App secrets where the workflow is called, and name the environment that holds them in the input environment; an environment gives its secrets only to a run on a branch that it accepts. Not a fix: github.token, because a pull request that it queues gets no merge_group run and blocks the merge queue.\n' "$missing"
exit 1
