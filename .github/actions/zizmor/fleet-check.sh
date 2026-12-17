#!/usr/bin/env bash
# shellcheck shell=bash
# Exits 1 when any caller fails, 2 when the caller list cannot be read.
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
allowed=$(yq -o=json '.on.workflow_call.inputs | keys' "$here/../../workflows/pr-audit-workflows.yml")

callers=0
failed=()
for repository in $repositories; do
  [[ "$repository" != "$SKIP_REPOSITORY" ]] || continue
  file="$work/${repository//\//_}.yml"
  errors="$work/gh.err"
  if ! gh api -H 'Accept: application/vnd.github.raw' \
    "repos/$repository/contents/.github/workflows/pr-require-checks.yml" >"$file" 2>"$errors"; then
    if grep -q 'HTTP 404' -- "$errors"; then
      continue
    fi
    cat -- "$errors" >&2
    echo "::error title=zizmor fleet check::$repository pr-require-checks.yml could not be read"
    exit 2
  fi
  call=$(yq -o=json '[.jobs[] | select((.uses // "") | test("/pr-audit-workflows\.yml(@|$)"))][0] // ""' "$file")
  [[ "$call" != '""' ]] || continue
  callers=$((callers + 1))
  unknown=$(jq -r --argjson allowed "$allowed" '(.with // {}) | keys - $allowed | join(", ")' <<<"$call")
  if [[ -n "$unknown" ]]; then
    echo "::error title=zizmor fleet check::$repository passes inputs pr-audit-workflows.yml does not declare: ${unknown//[$'\r\n']/ }"
    failed+=("$repository")
    continue
  fi
  paths=$(jq -r '.with.paths // ".github/workflows .github/actions"' <<<"$call")
  paths=${paths//[$'\r\n']/ }
  threshold=$(jq -r '.with["fail-on-severity"] // "low"' <<<"$call")
  case "$threshold" in
    never | low | medium | high) ;;
    *)
      echo "::error title=zizmor fleet check::$repository passes a fail-on-severity that is not never, low, medium or high"
      failed+=("$repository")
      continue
      ;;
  esac

  checkout="$work/${repository//\//_}"
  echo "::group::zizmor fleet check: $repository (paths: $paths, fail-on-severity: $threshold)"
  git clone --quiet --depth 1 --no-tags -- "https://github.com/$repository.git" "$checkout"
  config="$standards/.github/zizmor.yaml"
  for std_candidate in .github/zizmor.yaml .github/zizmor.yml; do
    if [[ -f "$standards/$std_candidate" ]]; then
      config="$standards/$std_candidate"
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
  if [[ -n "$caller_config" ]]; then
    if grep -Eq '^  (unpinned-uses|dependabot-cooldown):' "$caller_config"; then
      config="$caller_config"
      local_overlay=""
      for local_candidate in .github/zizmor-local.yaml .github/zizmor-local.yml; do
        if [[ -f "$checkout/$local_candidate" ]]; then
          local_overlay="$checkout/$local_candidate"
          break
        fi
      done
      if [[ -n "$local_overlay" ]]; then
        merged="$work/${repository//\//_}-merged-zizmor.yml"
        node "$here/../resolve-zizmor-config/merge-config.mjs" --base "$config" --overlay "$local_overlay" --output "$merged"
        config="$merged"
      fi
    else
      merged="$work/${repository//\//_}-merged-zizmor.yml"
      node "$here/../resolve-zizmor-config/merge-config.mjs" --base "$config" --overlay "$caller_config" --output "$merged"
      config="$merged"
    fi
  fi
  echo "zizmor config: ${config#"$work"/}"
  status=0
  (cd "$checkout" && ZIZMOR="$ZIZMOR" VERSION="$VERSION" PATHS="$paths" FAIL_ON_SEVERITY="$threshold" \
    CONFIG="$config" ZIZMOR_TOKEN="$GH_TOKEN" ANNOTATE_FILES=false ANNOTATE_REPOSITORY="$repository" bash "$here/run.sh") || status=$?
  echo '::endgroup::'
  if ((status != 0)); then
    echo "::error title=zizmor fleet check::$repository fails under zizmor $VERSION (run.sh exit $status)"
    failed+=("$repository")
  fi
  rm -rf -- "${checkout:?}"
done

echo "zizmor fleet check: callers=$callers failed=${#failed[@]} version=$VERSION"
if ((callers == 0)); then
  echo "::error title=zizmor fleet check::no public caller of pr-audit-workflows.yml was found in $OWNER"
  exit 2
fi
((${#failed[@]} == 0)) || exit 1
