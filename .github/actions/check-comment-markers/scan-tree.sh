#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
bundled_patterns="$action_dir/comment-hygiene-patterns.sh"

# shellcheck source=comment-hygiene-patterns.sh
source "$bundled_patterns"

use_declarative_json=false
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

  use_declarative_json=true
}

scan_declarative_comment_line() {
  local lineno="${1%%:*}"
  local line="${1#*:}"
  local idx regex cs

  for ((idx = 0; idx < ${#strip_regexes[@]}; idx += 1)); do
    regex="${strip_regexes[$idx]}"
    cs="${strip_case_flags[$idx]}"
    if [[ "$cs" == "true" ]]; then
      shopt -u nocasematch
    else
      shopt -s nocasematch
    fi
    while [[ "$line" =~ $regex ]]; do
      line="${line/"${BASH_REMATCH[0]}"/"${BASH_REMATCH[1]:-} "}"
    done
  done

  for ((idx = 0; idx < ${#rule_regexes[@]}; idx += 1)); do
    regex="${rule_regexes[$idx]}"
    cs="${rule_case_flags[$idx]}"
    if [[ "$cs" == "true" ]]; then
      shopt -u nocasematch
    else
      shopt -s nocasematch
    fi
    if [[ "$line" =~ $regex ]]; then
      chp::_record_violation "$lineno" "${rule_kinds[$idx]}" "${rule_details[$idx]}"
      return
    fi
  done
}

scan_declarative_text() {
  local content="$1"
  local entry violations=0
  local nocase_was=0
  if shopt -q nocasematch; then
    nocase_was=1
  fi

  local comment_re='^[[:space:]]*(//|#|/\*|\*|<!--)'
  if [[ "$content" != *$'\n'* ]]; then
    if [[ "$content" =~ $comment_re ]]; then
      scan_declarative_comment_line "1:$content"
    fi
  else
    while IFS= read -r entry; do
      scan_declarative_comment_line "$entry"
    done < <(awk '/^[[:space:]]*(\/\/|#|\/\*|\*|<!--)/ { print NR ":" $0 }' <<<"$content")
  fi

  if [[ $nocase_was -eq 0 ]]; then
    shopt -u nocasematch
  else
    shopt -s nocasematch
  fi
  if [[ $violations -gt 0 ]]; then
    return 1
  fi
  return 0
}

if [[ -n "${PATTERNS_FILE:-}" && -n "${PATTERNS_FILE// /}" ]]; then
  if [[ ! -f "$PATTERNS_FILE" ]]; then
    echo "comment-hygiene: patterns file not found: $PATTERNS_FILE" >&2
    exit 2
  fi
  resolved_patterns="$(realpath -- "$PATTERNS_FILE")"
  resolved_bundled="$(realpath -- "$bundled_patterns")"
  if [[ "$resolved_patterns" == "$resolved_bundled" ]]; then
    :
  elif [[ "$PATTERNS_FILE" == *.json ]]; then
    load_declarative_patterns "$PATTERNS_FILE"
  else
    echo "comment-hygiene: refusing to source untrusted patterns file: $PATTERNS_FILE (use declarative .json or the bundled policy)" >&2
    exit 2
  fi
fi

# shellcheck disable=SC2329 # invoked from chp::scan_text and scan_declarative_comment_line.
chp::_record_violation() {
  local rec
  printf -v rec '%s:%s:%s' "$1" "$2" "$3"
  local -n _chp_sink="$chp_violation_sink"
  _chp_sink+=("$rec")
  violations=$((violations + 1))
}

read -ra scan_globs <<<"${EXTENSIONS:-}"
read -ra excludes <<<"${EXCLUDE:-}"

# shellcheck source=coarse-prefilter.sh
source "$action_dir/coarse-prefilter.sh"
coarse_re="$(chp::coarse_re)"

matches=$(mktemp)
errfile=$(mktemp)
scan_stdout=$(mktemp)
trap 'rm -f "$matches" "$errfile" "$scan_stdout"' EXIT
grep_rc=0
git grep -niE "$coarse_re" -- "${scan_globs[@]}" "${excludes[@]}" >"$matches" 2>"$errfile" || grep_rc=$?
if [[ "$grep_rc" -ne 0 && "$grep_rc" -ne 1 ]]; then
  echo "comment-hygiene: git grep failed (exit $grep_rc):" >&2
  cat "$errfile" >&2
  exit 2
fi

violations=0
reported=0
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  file="${match%%:*}"
  rest="${match#*:}"
  lineno="${rest%%:*}"
  content="${rest#*:}"

  scan_rc=0
  chp_violation_sink=__chp_scan_hits
  __chp_scan_hits=()
  {
    set +e
    if [[ "$use_declarative_json" == "true" ]]; then
      scan_declarative_text "$content"
    else
      chp::scan_text "$content"
    fi
    scan_rc=$?
    set -e
  } >"$scan_stdout"
  if [[ "$scan_rc" -eq 0 ]]; then
    continue
  fi

  if ((${#__chp_scan_hits[@]} > 0)); then
    detail_lines=("${__chp_scan_hits[@]}")
  else
    mapfile -t detail_lines <"$scan_stdout"
  fi

  for detail_line in "${detail_lines[@]}"; do
    [[ -z "$detail_line" ]] && continue
    detail="${detail_line#*:}"
    printf '%s:%s:%s\n' "$file" "$lineno" "$detail"
    reported=$((reported + 1))
  done
done <"$matches"

if [[ "$reported" -eq 0 ]]; then
  echo "comment-hygiene: clean" >&2
  exit 0
fi
echo "comment-hygiene: $reported violation(s)" >&2
exit 1
