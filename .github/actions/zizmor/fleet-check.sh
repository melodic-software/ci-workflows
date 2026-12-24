#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

: "${ZIZMOR:?fleet-check: ZIZMOR is required}"
: "${GH_TOKEN:?fleet-check: GH_TOKEN is required}"
: "${RUNNER_TEMP:?fleet-check: RUNNER_TEMP is required}"
OWNER="${OWNER:-melodic-software}"
SKIP_REPOSITORY="${SKIP_REPOSITORY:-}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
VERSION=$(yq '.inputs.version.default' "$here/action.yml")
work=$(mktemp -d "$RUNNER_TEMP/zizmor-fleet.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

if ! repositories=$(gh api --paginate "orgs/$OWNER/repos?type=public&per_page=100" \
  --jq '.[] | select(.archived | not) | .full_name' | sort); then
  echo "::error title=zizmor fleet check::the public repositories of $OWNER could not be listed"
  exit 2
fi
standards=$(bash "$here/../download-standards/checkout.sh")
audits='.jobs[]
  | select(.uses == "melodic-software/ci-workflows/.github/workflows/*")
  | {"workflow": (.uses | sub("@.*$", "") | sub("^.*/", "")), "with": (.with // {})}
  | select(.workflow == "pr-audit-workflows.yml" or .workflow == "run-checks.yml")'
AUDIT_OFF_STATUS=3
export AUDIT_OFF_STATUS VERSION STANDARDS="$standards" WORK="$work"

callers=0
failed=()
for repository in $repositories; do
  [[ "$repository" != "$SKIP_REPOSITORY" ]] || continue
  checkout="$work/${repository//\//_}"
  if ! git clone --quiet --depth 1 --no-tags -- "https://github.com/$repository.git" "$checkout"; then
    echo "::error title=zizmor fleet check::$repository could not be cloned"
    exit 2
  fi
  calls=()
  for file in "$checkout"/.github/workflows/*.yml "$checkout"/.github/workflows/*.yaml; do
    [[ -f "$file" ]] || continue
    if ! found=$(yq -o=json -I=0 "$audits" "$file"); then
      echo "::error title=zizmor fleet check::$repository ${file#"$checkout"/} could not be read"
      exit 2
    fi
    [[ -z "$found" ]] || mapfile -t -O "${#calls[@]}" calls <<<"$found"
  done
  if ((${#calls[@]} > 0)); then
    audited=0
    status=0
    for call in "${calls[@]}"; do
      call_status=0
      bash "$here/fleet-audit.sh" "$repository" "$checkout" "$call" || call_status=$?
      ((call_status != AUDIT_OFF_STATUS)) || continue
      audited=1
      ((call_status == 0)) || status=1
    done
    callers=$((callers + audited))
    ((status == 0)) || failed+=("$repository")
  fi
  rm -rf -- "${checkout:?}"
done

echo "zizmor fleet check: callers=$callers failed=${#failed[@]} version=$VERSION"
if ((callers == 0)); then
  echo "::error title=zizmor fleet check::no public repository of $OWNER runs the workflow audit through run-checks.yml or pr-audit-workflows.yml. Fix: if callers are named above with the workflow audit off, remove zizmor: false, or its alias zizmorEnabled: false, from their options-json; if none of them sets it, the shared default is off, so set zizmor to true in components/check-defaults/check-defaults.json in melodic-software/standards and merge the standards sync here; if no caller is named, correct the query in fleet-check.sh. Not a fix: removing this check."
  exit 2
fi
((${#failed[@]} == 0)) || exit 1
