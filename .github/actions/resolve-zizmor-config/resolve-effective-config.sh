#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
CALLER_CONFIG="${CALLER_CONFIG:-}"
STANDARDS_CHECKOUT="${STANDARDS_CHECKOUT:-}"
LOCAL_OVERLAY="${LOCAL_OVERLAY:-}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

STANDARDS_CONFIG=""
STANDARDS_CONFIG_NAME=""
if [[ -n "$STANDARDS_CHECKOUT" ]]; then
  for candidate in .github/zizmor.yaml .github/zizmor.yml; do
    if [[ -f "$STANDARDS_CHECKOUT/$candidate" ]]; then
      STANDARDS_CONFIG="$STANDARDS_CHECKOUT/$candidate"
      STANDARDS_CONFIG_NAME="$candidate"
      break
    fi
  done
fi

HEAD_OVERLAY=""
for candidate in .github/zizmor.yaml .github/zizmor.yml zizmor.yaml zizmor.yml; do
  if [[ -f "$candidate" ]]; then
    HEAD_OVERLAY="$candidate"
    break
  fi
done

if [[ -z "$CALLER_CONFIG" ]]; then
  if [[ -z "$STANDARDS_CONFIG" ]]; then
    echo "::error::melodic-software/standards at ${STANDARDS_CHECKOUT##*/} has no .github/zizmor.yaml or .github/zizmor.yml."
    exit 2
  fi
  if [[ -n "$HEAD_OVERLAY" ]]; then
    : "${RUNNER_TEMP:?RUNNER_TEMP is required}"
    node "$here/merge-config.mjs" --base "$STANDARDS_CONFIG" --head-overlay "$HEAD_OVERLAY" --output "$RUNNER_TEMP/zizmor-validated-base.yml"
  fi
  echo "zizmor config: ${STANDARDS_CONFIG_NAME} from melodic-software/standards at ${STANDARDS_CHECKOUT##*/}"
  echo "config=$STANDARDS_CONFIG" >>"$GITHUB_OUTPUT"
  exit 0
fi

if [[ -z "$STANDARDS_CHECKOUT" ]]; then
  echo "config=$CALLER_CONFIG" >>"$GITHUB_OUTPUT"
  exit 0
fi

if grep -Eq '^  (unpinned-uses|dependabot-cooldown):' "$CALLER_CONFIG"; then
  local_overlay="$LOCAL_OVERLAY"
  if [[ -z "$local_overlay" ]]; then
    local_overlay_state="${RUNNER_TEMP:-}/zizmor-local-overlay.path"
    if [[ -n "${RUNNER_TEMP:-}" && -f "$local_overlay_state" ]]; then
      local_overlay="$(<"$local_overlay_state")"
    fi
  fi
  head_local_overlay=.github/zizmor-local.yaml
  if [[ -z "$local_overlay" && ! -f "$head_local_overlay" ]]; then
    echo "config=$CALLER_CONFIG" >>"$GITHUB_OUTPUT"
    exit 0
  fi
  if [[ -z "$STANDARDS_CONFIG" ]]; then
    echo "::error::melodic-software/standards at ${STANDARDS_CHECKOUT##*/} has no .github/zizmor.yaml or .github/zizmor.yml."
    exit 2
  fi
  : "${RUNNER_TEMP:?RUNNER_TEMP is required}"
  if [[ -z "$local_overlay" ]]; then
    node "$here/merge-config.mjs" --base "$STANDARDS_CONFIG" --head-overlay "$head_local_overlay" --output "$RUNNER_TEMP/zizmor-validated-base.yml"
    echo "config=$CALLER_CONFIG" >>"$GITHUB_OUTPUT"
    exit 0
  fi
  merged="$RUNNER_TEMP/zizmor-merged-config.yml"
  node "$here/merge-config.mjs" --base "$STANDARDS_CONFIG" --overlay "$local_overlay" --head-overlay "$head_local_overlay" --output "$merged"
  echo "zizmor config: merged local overlay onto ${STANDARDS_CONFIG_NAME} from melodic-software/standards at ${STANDARDS_CHECKOUT##*/}"
  echo "config=$merged" >>"$GITHUB_OUTPUT"
  exit 0
fi

if [[ -z "$STANDARDS_CONFIG" ]]; then
  echo "::error::melodic-software/standards at ${STANDARDS_CHECKOUT##*/} has no .github/zizmor.yaml or .github/zizmor.yml."
  exit 2
fi

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
merged="$RUNNER_TEMP/zizmor-merged-config.yml"
node "$here/merge-config.mjs" --base "$STANDARDS_CONFIG" --overlay "$CALLER_CONFIG" --head-overlay "${HEAD_OVERLAY:-.github/zizmor.yaml}" --output "$merged"
echo "zizmor config: merged overlay onto ${STANDARDS_CONFIG_NAME} from melodic-software/standards at ${STANDARDS_CHECKOUT##*/}"
echo "config=$merged" >>"$GITHUB_OUTPUT"
