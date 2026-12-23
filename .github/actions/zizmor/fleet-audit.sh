#!/usr/bin/env bash
# shellcheck shell=bash
# Exits 1 when the caller fails the audit it asks for.
set -euo pipefail
shopt -s inherit_errexit

: "${ZIZMOR:?fleet-audit: ZIZMOR is required}"
: "${VERSION:?fleet-audit: VERSION is required}"
: "${GH_TOKEN:?fleet-audit: GH_TOKEN is required}"
: "${STANDARDS:?fleet-audit: STANDARDS is required}"
: "${WORK:?fleet-audit: WORK is required}"
repository=$1
checkout=$2
call=$3

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

fail() {
  echo "::error title=zizmor fleet check::$repository $1"
  exit 1
}

workflow=$(jq -r .workflow <<<"$call")
reusable="$here/../../workflows/$workflow"
allowed=$(yq -o=json '.on.workflow_call.inputs | keys' "$reusable")
unknown=$(jq -r --argjson allowed "$allowed" '.with | keys - $allowed | join(", ")' <<<"$call")
[[ -z "$unknown" ]] || fail "passes inputs $workflow does not declare: ${unknown//[$'\r\n']/ }"

if [[ "$workflow" == run-checks.yml ]]; then
  options=$(jq -r '.with["options-json"] // "{}"' <<<"$call")
  settings="$WORK/settings"
  env -u BASE_REF -u CONFIG_PATH -u GITHUB_OUTPUT GITHUB_WORKSPACE="$checkout" RUN_ZIZMOR=true \
    OPTIONS_JSON="$options" node "$here/../resolve-run-checks-options/resolve.ts" >"$settings" ||
    fail "calls $workflow with options this check cannot read; the resolver's error is above. Fix: pass options-json as a JSON literal. Not a fix: removing the call."
  paths=$(sed -n 's/^zizmor-paths=//p' "$settings")
  threshold=$(sed -n 's/^zizmor-fail-on-severity=//p' "$settings")
else
  default_paths=$(yq '.on.workflow_call.inputs.paths.default' "$reusable")
  paths=$(jq -r --arg paths "$default_paths" '.with.paths // $paths' <<<"$call")
  paths=${paths//[$'\r\n']/ }
  threshold=$(jq -r '.with["fail-on-severity"] // "low"' <<<"$call")
fi
case "$threshold" in
  never | low | medium | high) ;;
  *) fail 'passes a fail-on-severity that is not never, low, medium or high' ;;
esac

config="$STANDARDS/.github/zizmor.yaml"
for candidate in .github/zizmor.yaml .github/zizmor.yml; do
  if [[ -f "$STANDARDS/$candidate" ]]; then
    config="$STANDARDS/$candidate"
    break
  fi
done
caller_config=""
for candidate in .github/zizmor.yaml .github/zizmor.yml zizmor.yaml zizmor.yml; do
  if [[ -f "$checkout/$candidate" ]]; then
    caller_config="$checkout/$candidate"
    break
  fi
done
overlays=()
if [[ -n "$caller_config" ]]; then
  if grep -Eq '^  (unpinned-uses|dependabot-cooldown):' "$caller_config"; then
    config="$caller_config"
  else
    overlays+=("$caller_config")
  fi
fi
if [[ -f "$checkout/.github/zizmor-local.yaml" ]]; then
  overlays+=("$checkout/.github/zizmor-local.yaml")
fi
for index in "${!overlays[@]}"; do
  merged="$WORK/merged-zizmor-$index.yml"
  node "$here/../resolve-zizmor-config/merge-config.mjs" --base "$config" --overlay "${overlays[index]}" --output "$merged" ||
    fail "has a config that does not merge onto standards': ${overlays[index]#"$checkout"/}. The merge error is above. Fix: correct that file. Not a fix: turning a standards rule off in it."
  config="$merged"
done

echo "::group::zizmor fleet check: $repository through $workflow (paths: $paths, fail-on-severity: $threshold)"
echo "zizmor config: ${config#"$WORK"/}"
status=0
(cd "$checkout" && ZIZMOR="$ZIZMOR" VERSION="$VERSION" PATHS="$paths" FAIL_ON_SEVERITY="$threshold" \
  CONFIG="$config" ZIZMOR_TOKEN="$GH_TOKEN" ANNOTATE_FILES=false ANNOTATE_REPOSITORY="$repository" bash "$here/run.sh") || status=$?
echo '::endgroup::'
((status == 0)) || fail "fails under zizmor $VERSION (run.sh exit $status)"
