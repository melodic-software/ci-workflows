#!/usr/bin/env bash
set -uo pipefail

: "${MODE:?MODE is required}"
: "${ROOT:?ROOT is required}"
: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"

case "$MODE" in
  advisory | enforcing) ;;
  *)
    echo "::error::mode must be 'advisory' or 'enforcing', got '$MODE'."
    exit 1
    ;;
esac

if [[ ! -d "$ROOT" ]]; then
  echo "::error::root '$ROOT' is not a directory."
  exit 1
fi

lint="$STANDARDS_ROOT/components/github-actions-conventions/naming-lint.mjs"
if [[ ! -f "$lint" ]]; then
  echo "::error::naming-lint.mjs missing under $STANDARDS_ROOT."
  exit 1
fi

root_path="$(cd -- "$ROOT" && pwd -P)"
standards_path="$(cd -- "$STANDARDS_ROOT" && pwd -P)"
if [[ "$root_path" == / || "$standards_path/" == "$root_path/"* ]]; then
  echo "::error::the standards checkout $STANDARDS_ROOT lies inside the checked root '$ROOT', so naming-lint would report standards' own files as findings; check standards out outside the root."
  exit 1
fi

args=(--root "$ROOT" --mode "$MODE" --format text)
if [[ -n "${REPOSITORY:-}" ]]; then
  args+=(--repository "$REPOSITORY")
fi

report="$(mktemp)"
trap 'rm -f "$report"' EXIT
status=0
node "$lint" "${args[@]}" >"$report" 2>&1 || status=$?

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### naming-lint ($MODE)"
    echo '```text'
    cat "$report"
    echo '```'
  } >>"$GITHUB_STEP_SUMMARY"
fi
# A job id can hold a line break, so the report is printed with workflow commands off:
# https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#stopping-and-starting-workflow-commands
resume_token="$(node -p 'crypto.randomUUID()')"
echo "::stop-commands::$resume_token"
cat "$report"
echo "::$resume_token::"

if ((status == 1)); then
  echo "::error::naming-lint found blocking naming findings in $ROOT; see the log or step summary. Fix: rename per melodic-software/standards components/github-actions-conventions. Not a fix: advisory mode, or a new vocabulary word where an existing one fits."
elif ((status != 0)); then
  echo "::error::naming-lint could not run (exit $status); see the log."
fi
exit "$status"
