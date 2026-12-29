#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
organization_patterns="${STANDARDS_DIR:?name a checkout of melodic-software/standards}/components/comment-hygiene/comment-hygiene-patterns.sh"

# shellcheck source=/dev/null
source "$organization_patterns"
# shellcheck source=../_shared/workflow-command.sh
source "$action_dir/../_shared/workflow-command.sh"

strip_regexes=()
strip_case_flags=()
rule_kinds=()
rule_details=()
rule_regexes=()
rule_case_flags=()

load_declarative_patterns() {
  local json_file="$1"
  if ! jq -e 'type == "object" and (.rules | type == "array") and ((.stripPatterns // []) | type == "array")' "$json_file" >/dev/null 2>&1; then
    echo "comment-hygiene: invalid declarative JSON patterns file: $json_file" >&2
    exit 2
  fi
  if ! jq -e '
    (.rules | all(type == "object" and (.kind | type == "string") and (.detail | type == "string") and (.regex | type == "string") and ((.caseSensitive // false) | type == "boolean")))
    and ((.stripPatterns // []) | all(type == "object" and (.regex | type == "string") and ((.caseSensitive // false) | type == "boolean")))
  ' "$json_file" >/dev/null 2>&1; then
    echo "comment-hygiene: malformed rule entry in patterns file: $json_file" >&2
    exit 2
  fi

  local regex cs kind detail
  while IFS= read -r -d '' regex && IFS= read -r -d '' cs; do
    strip_regexes+=("$regex")
    strip_case_flags+=("$cs")
  done < <(jq -j '(.stripPatterns // [])[] | .regex, "\u0000", ((.caseSensitive // false) | tostring), "\u0000"' "$json_file")

  while IFS= read -r -d '' kind && IFS= read -r -d '' detail && IFS= read -r -d '' regex && IFS= read -r -d '' cs; do
    rule_kinds+=("$kind")
    rule_details+=("$detail")
    rule_regexes+=("$regex")
    rule_case_flags+=("$cs")
  done < <(jq -j '.rules[] | .kind, "\u0000", .detail, "\u0000", .regex, "\u0000", ((.caseSensitive // false) | tostring), "\u0000"' "$json_file")

  chp::_scan_comment_line() {
    scan_declarative_comment_line "$1"
  }
}

set_case_sensitivity() {
  if [[ "$1" == "true" ]]; then
    shopt -u nocasematch
  else
    shopt -s nocasematch
  fi
}

scan_declarative_comment_line() {
  local lineno="${1%%:*}"
  local line="${1#*:}"
  local idx regex previous

  for ((idx = 0; idx < ${#strip_regexes[@]}; idx += 1)); do
    regex="${strip_regexes[$idx]}"
    set_case_sensitivity "${strip_case_flags[$idx]}"
    while [[ "$line" =~ $regex ]]; do
      previous="$line"
      line="${line/"${BASH_REMATCH[0]}"/"${BASH_REMATCH[1]:-} "}"
      [[ "$line" != "$previous" && ${#line} -le ${#previous} ]] || break
    done
  done

  for ((idx = 0; idx < ${#rule_regexes[@]}; idx += 1)); do
    regex="${rule_regexes[$idx]}"
    set_case_sensitivity "${rule_case_flags[$idx]}"
    if [[ "$line" =~ $regex ]]; then
      chp::_record_violation "$lineno" "${rule_kinds[$idx]}" "${rule_details[$idx]}"
      return
    fi
  done
}

if [[ -n "${PATTERNS_FILE:-}" && -n "${PATTERNS_FILE// /}" ]]; then
  if [[ ! -f "$PATTERNS_FILE" ]]; then
    echo "comment-hygiene: patterns file not found: $PATTERNS_FILE" >&2
    exit 2
  fi
  resolved_patterns="$(realpath -- "$PATTERNS_FILE")"
  resolved_organization="$(realpath -- "$organization_patterns")"
  if [[ "$resolved_patterns" == "$resolved_organization" ]]; then
    :
  elif [[ "$PATTERNS_FILE" == *.json ]]; then
    load_declarative_patterns "$PATTERNS_FILE"
  else
    echo "comment-hygiene: refusing to source untrusted patterns file: $PATTERNS_FILE (use declarative .json or the organization policy)" >&2
    exit 2
  fi
fi

chp::_record_violation() {
  scan_hits+=("$2:$3")
  violations=$((violations + 1))
}

explain_fix() {
  if [[ "${#rule_regexes[@]}" -gt 0 ]]; then
    echo "Fix: do what the comment defers, then delete it, or correct it to what $PATTERNS_FILE accepts."
  else
    echo "Fix for warning-marker: do the work now and delete the comment, or replace the marker, also a FIXME, HACK or XXX, with TODO(#12), where 12 is the open issue that holds the work."
    echo "Fix for tracker-ref: delete the reference from the comment, and put it in the commit message or the pull request."
  fi
  echo "Not a fix: splitting or misspelling the marker or the reference, excluding the file, or changing the patterns."
}

read -ra scan_globs <<<"${EXTENSIONS:-}"
read -ra excludes <<<"${EXCLUDE:-}"

# shellcheck source=coarse-prefilter.sh
source "$action_dir/coarse-prefilter.sh"
coarse_re="$(chp::coarse_re)"

matches=$(mktemp)
errfile=$(mktemp)
trap 'rm -f "$matches" "$errfile"' EXIT
grep_rc=0
git grep -z -IniE "$coarse_re" -- "${scan_globs[@]}" "${excludes[@]}" >"$matches" 2>"$errfile" || grep_rc=$?
if [[ "$grep_rc" -ne 0 && "$grep_rc" -ne 1 ]]; then
  echo "comment-hygiene: git grep failed (exit $grep_rc):" >&2
  cat "$errfile" >&2
  exit 2
fi

reported=0
while IFS= read -r -d '' file && IFS= read -r -d '' lineno && IFS= read -r content; do
  scan_hits=()
  set +e
  chp::scan_text "$content"
  set -e
  for detail in "${scan_hits[@]}"; do
    print_names "$file:$lineno:$detail"
    reported=$((reported + 1))
  done
done <"$matches"

echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
if [[ "$reported" -eq 0 ]]; then
  echo "comment-hygiene: clean" >&2
else
  echo "comment-hygiene: $reported violation(s)" >&2
  explain_fix >&2
  exit 1
fi
