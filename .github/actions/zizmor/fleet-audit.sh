#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${ZIZMOR:?fleet-audit: ZIZMOR is required}"
: "${VERSION:?fleet-audit: VERSION is required}"
: "${GH_TOKEN:?fleet-audit: GH_TOKEN is required}"
: "${STANDARDS:?fleet-audit: STANDARDS is required}"
: "${WORK:?fleet-audit: WORK is required}"
: "${AUDIT_OFF_STATUS:?fleet-audit: AUDIT_OFF_STATUS is required}"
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
  run_zizmor=$(jq -r '.with["run-zizmor"] // false' <<<"$call")
  settings="$WORK/settings"
  env -u BASE_REF -u CONFIG_PATH -u GITHUB_OUTPUT GITHUB_WORKSPACE="$checkout" RUN_ZIZMOR="$run_zizmor" \
    OPTIONS_JSON="$options" node "$here/../resolve-run-checks-options/resolve.ts" >"$settings" ||
    fail "calls $workflow with options this check cannot read; the resolver's error is above. Fix: correct the option or file that it names; options-json must be a JSON literal, because this check cannot evaluate an expression. Not a fix: removing the call."
  if grep -qx 'zizmor=false' "$settings"; then
    echo "zizmor fleet check: $repository calls $workflow with the workflow audit off"
    exit "$AUDIT_OFF_STATUS"
  fi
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

resolver="$here/../resolve-zizmor-config"
found="$WORK/found-config"
resolved="$WORK/resolved-config"
: >"$found"
: >"$resolved"
(cd "$checkout" && RUNNER_TEMP="$WORK" BASE_SHA="" REPOSITORY="$repository" GITHUB_OUTPUT="$found" \
  bash "$resolver/find-caller-config.sh") || fail 'has a zizmor config that could not be found; the error is above'
caller_config=$(sed -n 's/^file=//p' "$found")
local_overlay=$(sed -n 's/^local-overlay=//p' "$found")
(cd "$checkout" && RUNNER_TEMP="$WORK" CALLER_CONFIG="$caller_config" LOCAL_OVERLAY="$local_overlay" \
  STANDARDS_CHECKOUT="$STANDARDS" GITHUB_OUTPUT="$resolved" bash "$resolver/resolve-effective-config.sh") ||
  fail "has a config that does not merge onto standards': ${local_overlay:-$caller_config}. The merge error is above. Fix: correct that file. Not a fix: turning a standards rule off in it."
config=$(sed -n 's/^config=//p' "$resolved")

echo "::group::zizmor fleet check: $repository through $workflow (paths: $paths, fail-on-severity: $threshold)"
echo "zizmor config: ${config#"$WORK"/}"
status=0
(cd "$checkout" && ZIZMOR="$ZIZMOR" VERSION="$VERSION" PATHS="$paths" FAIL_ON_SEVERITY="$threshold" \
  CONFIG="$config" ZIZMOR_TOKEN="$GH_TOKEN" ANNOTATE_FILES=false ANNOTATE_REPOSITORY="$repository" bash "$here/run.sh") || status=$?
echo '::endgroup::'
((status == 0)) || fail "fails under zizmor $VERSION (run.sh exit $status)"
