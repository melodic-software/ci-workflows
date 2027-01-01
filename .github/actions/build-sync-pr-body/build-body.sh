#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${MANIFEST:?MANIFEST is required}"
: "${PR_BODY:?PR_BODY is required}"
: "${STANDARDS_REF:?STANDARDS_REF is required}"
: "${STANDARDS_SHA:?STANDARDS_SHA is required}"
: "${TARGET:?TARGET is required}"
REFS="${REFS:-}"
TARGET_COUNT="${TARGET_COUNT:-0}"
advances_own=false
advances_official=false
read -ra lock_advances <<<"${LOCK_ADVANCES:-}"
for kind in "${lock_advances[@]}"; do
  case "$kind" in
    ci-workflows) advances_own=true ;;
    official) advances_official=true ;;
    *) ;;
  esac
done

qualified_ref_pattern='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+$'
bare_ref_pattern='^#[0-9]+$'
open_issues=()
if [[ -n "${REFS//[[:space:],]/}" ]]; then
  while IFS= read -r raw_ref; do
    raw_ref="${raw_ref#"${raw_ref%%[![:space:]]*}"}"
    raw_ref="${raw_ref%"${raw_ref##*[![:space:]]}"}"
    [[ -n "$raw_ref" ]] || continue
    if [[ "$raw_ref" =~ ^[0-9]+$ ]]; then
      raw_ref="#${raw_ref}"
    fi
    if [[ "$raw_ref" =~ $bare_ref_pattern ]]; then
      if [[ "$TARGET_COUNT" != '1' ]]; then
        echo "::error::Bare issue ref '${raw_ref}' is ambiguous across ${TARGET_COUNT} sync targets; use owner/repo#N or narrow targets to one repository." >&2
        exit 1
      fi
    elif [[ ! "$raw_ref" =~ $qualified_ref_pattern ]]; then
      echo "::error::Invalid refs entry '${raw_ref}'; expected owner/repo#N (or #N for a single target)." >&2
      exit 1
    fi
    open_issues+=("$raw_ref")
  done < <(printf '%s\n' "$REFS" | tr ',' '\n')
fi
summary="$(
  printf 'Automated exact-file synchronization from '
  printf "[\`melodic-software/standards@%s\`](https://github.com/melodic-software/standards/commit/%s)" \
    "$STANDARDS_SHA" "$STANDARDS_SHA"
  printf " (requested ref \`%s\`).\n\n" "$STANDARDS_REF"
  printf "Managed component mappings applied to \`%s\`:\n\n" "$TARGET"
  bash .standards-src/distribution/sync-manifest.sh mappings \
    --source-root .standards-src \
    --manifest "$MANIFEST" \
    --target "$TARGET"
  if [[ "$advances_own" == true ]]; then
    printf "\nAlso advances the locked \`melodic-software/ci-workflows\` commit in \`.github/workflows/actions.lock\` to its current \`main\`. No third-party tag in the lock moves.\n"
  fi
  if [[ "$advances_official" == true ]]; then
    printf "\nAlso advances official actions in \`.github/workflows/actions.lock\` to the commit their tag now points to, once their release has waited as long as standards' dependabot-policy asks. No third-party tag in the lock moves.\n"
  fi
  for issue in "${open_issues[@]}"; do
    printf '\nThis sync carries a change of %s, which stays open.\n' "$issue"
  done
  printf '\nDo not hand-edit these managed files downstream; change their standards source instead.\n'
)"
jq -n --arg summary "$summary" \
  '{summary: $summary, unverified: ["This run did not test the files in the target repository. Its own checks and review do."]}' |
  node "${BASH_SOURCE[0]%/*}/../../scripts/render-pr-text.mjs" >"$PR_BODY"
