#!/usr/bin/env bash
set -euo pipefail

readonly CANARY="melodic-software/ci-workflows"
readonly SANDBOX="melodic-software/pr-pipeline-sandbox"

repository="${TARGET_REPOSITORY:-}" ref="${TARGET_REF:-}"
caller="${CALLER_REPOSITORY:?CALLER_REPOSITORY is not set}"

fail() {
  echo "::error title=Checkout target refused::$1 Fix: remove the \`repository\` and \`ref\` inputs from the call, so the checks read the calling repository at the commit of the run."
  exit 1
}

if [[ -z $repository || $repository == "$caller" ]]; then
  [[ -z $ref ]] || fail "\`ref\` is only for the canary of $CANARY."
  exit 0
fi

[[ $repository == "$SANDBOX" && $caller == "$CANARY" ]] ||
  fail "Only $CANARY may read another repository, and only $SANDBOX."
[[ ${CALLER_EVENT:-} == push || ${CALLER_EVENT:-} == workflow_dispatch ]] ||
  fail "Only a push or workflow_dispatch run may read $SANDBOX."
[[ -n ${DEFAULT_BRANCH:-} && ${CALLER_REF:-} == "refs/heads/$DEFAULT_BRANCH" ]] ||
  fail "Only a run on the default branch may read $SANDBOX."
[[ $ref =~ ^[0-9a-f]{40}$ ]] ||
  fail "$SANDBOX is read at a full commit SHA, and \`ref\` is not one."
