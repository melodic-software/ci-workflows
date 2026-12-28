# shellcheck shell=bash

readonly DEFAULT_SECTION_ALIASES='Fix=Changes'

extract_template_sections() {
  awk '
function trim(s) {
  sub(/^[ \t\r\n]+/, "", s)
  sub(/[ \t\r\n]+$/, "", s)
  return s
}
function run_length(s, ch,   n) {
  n = 0
  while (substr(s, n + 1, 1) == ch) n++
  return n
}
function has_closing_run(s, start, ticks,   col, stop) {
  col = start
  while (col <= length(s)) {
    if (substr(s, col, 1) != "`") { col++; continue }
    stop = col + 1
    while (substr(s, stop, 1) == "`") stop++
    if (stop - col == ticks) return 1
    col = stop
  }
  return 0
}
BEGIN {
  comment_open = 0
  fence_char = ""
  fence_len = 0
}
{
  line = $0
  sub(/\r$/, "", line)
  if (!comment_open) {
    indent = 0
    while (substr(line, indent + 1, 1) == " ") indent++
    rest = substr(line, indent + 1)
    marker_char = substr(rest, 1, 1)
    marker_run = (marker_char == "`" || marker_char == "~") ? run_length(rest, marker_char) : 0
    is_marker = (indent <= 3 && marker_run >= 3)
    info = is_marker ? substr(rest, marker_run + 1) : ""
    if (fence_char != "") {
      if (is_marker && marker_char == fence_char && marker_run >= fence_len && info ~ /^[ \t]*$/) {
        fence_char = ""
        fence_len = 0
      }
      next
    }
    if (is_marker && !(marker_char == "`" && index(info, "`") > 0)) {
      fence_char = marker_char
      fence_len = marker_run
      next
    }
  }
  rendered = ""
  inline_ticks = 0
  idx = 1
  len = length(line)
  while (idx <= len) {
    if (comment_open) {
      close_at = index(substr(line, idx), "-->")
      if (close_at == 0) break
      comment_open = 0
      idx = idx + close_at - 1 + 3
      continue
    }
    ch = substr(line, idx, 1)
    if (ch == "`") {
      stop = idx + 1
      while (substr(line, stop, 1) == "`") stop++
      ticks = stop - idx
      if (inline_ticks == 0 && has_closing_run(line, stop, ticks)) {
        inline_ticks = ticks
      } else if (inline_ticks == ticks) {
        inline_ticks = 0
      }
      rendered = rendered substr(line, idx, ticks)
      idx = stop
      continue
    }
    if (inline_ticks == 0 && substr(line, idx, 4) == "<!--") {
      comment_open = 1
      idx += 4
      continue
    }
    rendered = rendered ch
    idx++
  }
  trimmed = trim(rendered)
  if (substr(trimmed, 1, 2) == "##") {
    heading = substr(trimmed, 3)
    if (heading ~ /^[ \t]+/) {
      sub(/^[ \t]+/, "", heading)
      sub(/[ \t]+#+$/, "", heading)
      heading = trim(heading)
      key = tolower(heading)
      if (heading != "" && !(key in seen)) {
        seen[key] = 1
        print heading
      }
    }
  }
}
'
}

# shellcheck disable=SC2310 # extract_template_sections is one awk run; `|| return 1` passes its failure on.
resolve_required_sections() {
  local response_file="$1" extracted="" candidate template_body=""
  if [[ -f "$response_file" ]]; then
    template_body="$(jq -r '
      (.data.repository.pullRequestTemplates // [])
      | map(select(type == "object" and (.body | type) == "string" and ((.body | gsub("[ \t\r\n]+"; "")) != "")))
      | (map(select(((.filename // "") | ascii_downcase) | test("(^|/)pull_request_template\\.md$"))) | first) // first
      | .body // empty
    ' <"$response_file" 2>/dev/null || true)"
    if [[ -n "$template_body" ]]; then
      extracted="$(printf '%s\n' "$template_body" | extract_template_sections)" || return 1
    fi
  fi
  if [[ -z "$extracted" ]]; then
    for candidate in \
      .github/PULL_REQUEST_TEMPLATE.md \
      .github/pull_request_template.md \
      PULL_REQUEST_TEMPLATE.md \
      pull_request_template.md \
      docs/PULL_REQUEST_TEMPLATE.md \
      docs/pull_request_template.md; do
      if [[ -f "$candidate" && -r "$candidate" ]]; then
        extracted="$(extract_template_sections <"$candidate")" || return 1
        if [[ -n "$extracted" ]]; then
          break
        fi
      fi
    done
  fi
  if [[ -n "$extracted" ]]; then
    printf '%s\n' "$extracted"
  else
    printf '%s\n' Summary Fix Verification
  fi
}

resolve_section_aliases() {
  if [[ -n "${SECTION_ALIASES+set}" ]]; then
    printf '%s\n' "$SECTION_ALIASES"
    return
  fi

  local standards_dir="${resolved_standards_dir:-}"
  if [[ -z "$standards_dir" ]]; then
    if ! standards_dir="$(GITHUB_STEP_SUMMARY='' bash "${BASH_SOURCE[0]%/*}/../../download-standards/checkout.sh")"; then
      standards_dir=""
      if [[ -n "${STANDARDS_DIR:-}" && -n "${STANDARDS_REF:-}" ]]; then
        standards_dir="${STANDARDS_DIR}/${STANDARDS_REF}"
      else
        echo "::warning::check-contract: could not read body.sectionAliases from melodic-software/standards; falling back to default ${DEFAULT_SECTION_ALIASES}." >&2
      fi
    fi
  fi
  local policy_file="${standards_dir}/components/pr-convention-policy/policy.json"
  if [[ -z "$standards_dir" || ! -f "$policy_file" || ! -r "$policy_file" ]]; then
    printf '%s\n' "$DEFAULT_SECTION_ALIASES"
    return
  fi

  jq -ers --arg fallback "$DEFAULT_SECTION_ALIASES" '
    select(length == 1 and (.[0] | type == "object"))
    | .[0].body.sectionAliases
    | if . == null then $fallback
      elif type != "object" then error("expected body.sectionAliases to be an object")
      else
        to_entries | map(
          if (.key | test("[=[:cntrl:]]|^\\s*$")) or (.value | type != "array")
            or any(.value[]; type != "string" or test("[,[:cntrl:]]|^\\s*$"))
          then error("invalid section alias entry")
          else "\(.key)=\(.value | join(","))"
          end
        ) | join("\n")
      end
  ' <"$policy_file"
}
