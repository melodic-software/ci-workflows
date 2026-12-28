# shellcheck shell=bash

analyze_body() {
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

# A backtick run of the same length later on this line closes an inline span.
# The upstream implementation also scans following lines; a multi-line inline
# span in a PR body is not a shape this gate needs to model.
function has_closing_run(s, start, ticks,   col, stop) {
  col = start
  while (col <= length(s)) {
    if (substr(s, col, 1) != "`") {
      col++
      continue
    }
    stop = col + 1
    while (substr(s, stop, 1) == "`") stop++
    if (stop - col == ticks) return 1
    col = stop
  }
  return 0
}

# The negation window is the last five words before the keyword, cut at the
# nearest sentence punctuation. The backward scan stops at whichever comes
# first, so each call costs the window, not the whole preceding line; copying
# the preceding text per keyword made a long run of keywords super-quadratic.
function negation_trigger(line, keyword_index,   start, i, ch, width, in_word, has_letter, seen, tail, count, words, word, lower) {
  in_word = 0
  has_letter = 0
  seen = 0
  i = keyword_index - 1
  while (i >= 1) {
    ch = substr(line, i, 1)
    width = 0
    if (ch ~ /[A-Za-z]/) {
      width = 1
      has_letter = 1
    } else if (ch == "'"'"'" || ch == apostrophe) {
      width = 1
    } else if (i >= 3 && substr(line, i - 2, 3) == apostrophe) {
      # A byte-oriented awk sees the typographic apostrophe as three characters.
      width = 3
    }
    if (width) {
      in_word = 1
      i -= width
      continue
    }
    # A word is a run of letters and apostrophes holding at least one letter.
    if (in_word && has_letter && ++seen == 5) break
    in_word = 0
    has_letter = 0
    if (ch == "." || ch == "!" || ch == "?" || ch == ";" || ch == ",") break
    i--
  }
  start = i + 1
  tail = substr(line, start, keyword_index - start)
  # Normalize a typographic apostrophe to the straight one so
  # "doesn<U+2019>t close #N" is detected like "doesn'"'"'t".
  gsub(apostrophe, "'"'"'", tail)
  count = 0
  while (match(tail, /[A-Za-z][A-Za-z'"'"']*/)) {
    count++
    words[count] = substr(tail, RSTART, RLENGTH)
    tail = substr(tail, RSTART + RLENGTH)
  }
  for (i = 1; i <= count; i++) {
    word = words[i]
    lower = tolower(word)
    # Correlative "not only ... but" is affirmative, not a disclaimer.
    if (lower == "not" && i < count && tolower(words[i + 1]) == "only") continue
    if (lower == "not" || lower == "never" || lower == "no" || lower == "without" ||
        lower == "deliberately" || lower == "intentionally") return word
    if (tolower(substr(word, length(word) - 2)) == "n'"'"'t") return word
  }
  return ""
}

function scan_line(line,   indent, rest, lower, marked, pieces, count, i, position, start, len, before, after, text, trigger) {
  indent = 0
  while (substr(line, indent + 1, 1) == " ") indent++
  if (indent <= 3) {
    rest = tolower(substr(line, indent + 1))
    if (rest ~ non_closing_regex) {
      has_non_closing = 1
    }
  }
  lower = tolower(line)
  # One gsub pass finds the same successive leftmost-longest matches as calling
  # match() on each remainder, without rescanning the rest of the line per
  # match. A record never holds a newline, so it can fence each match; the
  # pieces then alternate text, match, text.
  marked = lower
  gsub(closing_regex, "\n&\n", marked)
  count = split(marked, pieces, "\n")
  position = 1
  for (i = 1; i < count; i += 2) {
    start = position + length(pieces[i])
    len = length(pieces[i + 1])
    position = start + len
    before = (start > 1) ? substr(lower, start - 1, 1) : ""
    after = substr(lower, start + len, 1)
    # Word-boundary equivalent of the upstream /\b...\b/ anchors.
    if (before ~ /[a-z0-9_]/) continue
    if (after ~ /[a-z0-9_]/) continue
    # A custom id can contain hyphens, so "ENG-123-extra" is not a complete
    # ENG-123; `#N` keeps the original boundary.
    if (custom && after == "-") continue
    text = substr(line, start, len)
    trigger = negation_trigger(line, start)
    if (trigger != "") {
      if (!(text in negated_trigger)) {
        negated_count++
        negated_order[negated_count] = text
        negated_trigger[text] = trigger
      }
    } else {
      has_closing = 1
    }
  }
}

function index_sections(   i, line, heading) {
  for (i = 1; i <= line_count; i++) {
    line = trim(masked[i])
    if (line ~ /^##?[ \t]+/) {
      heading = ""
      if (!sub(/^##[ \t]+/, "", line)) continue
      sub(/[ \t]+#+$/, "", line)
      line = tolower(trim(line))
      if (line == "" || (line in section_filled)) continue
      heading = line
      section_filled[heading] = 0
    } else if (heading != "" && line != "") {
      section_filled[heading] = 1
    }
  }
}

function section_report(name,   candidates, count, i, candidate, key, aliases, first_match) {
  count = split(section_aliases[tolower(name)], candidates, ",")
  candidates[0] = name
  for (i = 0; i <= count; i++) {
    candidate = trim(candidates[i])
    if (candidate == "") continue
    if (i > 0) aliases = aliases (aliases == "" ? "" : ",") candidate
    key = tolower(candidate)
    if (!(key in section_filled)) continue
    if (section_filled[key]) return
    if (first_match == "") first_match = candidate
  }
  if (first_match == "") {
    print "section-missing\t" name (aliases == "" ? "" : "\t" aliases)
  } else {
    print "section-empty\t" first_match "\t" name
  }
}

BEGIN {
  # U+2019 RIGHT SINGLE QUOTATION MARK, written as its UTF-8 bytes so the source
  # of this action stays plain ASCII.
  apostrophe = "\342\200\231"
  # The caller pattern arrives through ENVIRON, so awk applies no escape
  # processing to it and it never becomes program text.
  ref = tolower(ENVIRON["ISSUE_REF_PATTERN"])
  gsub(/\[:upper:\]/, "[:alpha:]", ref)
  ref = "(" ref ")"
  custom = (ENVIRON["ISSUE_REF_PATTERN"] != ENVIRON["DEFAULT_ISSUE_REF_PATTERN"])
  non_closing_regex = "^([-*+][ \t]+)?(refs|relates[ \t]+to):[ \t]*" ref "[ \t]*$"
  # A custom id can start with letters, so the keyword needs a real separator,
  # or "fixture-1" would read as the keyword "fix" followed by an id. `#N` cannot continue a word,
  # so the default keeps the original optional separator exactly.
  separator = custom ? "([ \t]+|[ \t]*:[ \t]*)" : "[ \t]*:?[ \t]*"
  closing_regex = "(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)" separator ref
  raw_req_count = split(ENVIRON["REQUIRED_SECTIONS"], raw_req, "\n")
  for (i = 1; i <= raw_req_count; i++) {
    req_name = trim(raw_req[i])
    if (req_name != "") req_sections[++req_count] = req_name
  }
  if (req_count == 0) {
    req_sections[1] = "Summary"
    req_sections[2] = "Fix"
    req_sections[3] = "Verification"
    req_count = 3
  }
  raw_alias_spec = ("SECTION_ALIASES" in ENVIRON) ? ENVIRON["SECTION_ALIASES"] : "Fix=Changes"
  alias_count = split(raw_alias_spec, raw_aliases, "\n")
  for (i = 1; i <= alias_count; i++) {
    eq = index(raw_aliases[i], "=")
    if (!eq) continue
    key = tolower(trim(substr(raw_aliases[i], 1, eq - 1)))
    section_aliases[key] = trim(substr(raw_aliases[i], eq + 1))
  }
}

{
  line = $0
  sub(/\r$/, "", line)

  if (!comment_open && inline_ticks == 0) {
    indent = 0
    while (substr(line, indent + 1, 1) == " ") indent++
    rest = substr(line, indent + 1)
    marker_char = substr(rest, 1, 1)
    marker_run = 0
    if (marker_char == "`" || marker_char == "~") marker_run = run_length(rest, marker_char)
    is_marker = (indent <= 3 && marker_run >= 3)
    info = is_marker ? substr(rest, marker_run + 1) : ""

    if (fence_char != "") {
      masked[++line_count] = ""
      if (is_marker && marker_char == fence_char && marker_run >= fence_len && info ~ /^[ \t]*$/) {
        fence_char = ""
        fence_len = 0
      }
      next
    }
    if (is_marker && !(marker_char == "`" && index(info, "`") > 0)) {
      fence_char = marker_char
      fence_len = marker_run
      masked[++line_count] = ""
      next
    }
    if (substr(line, 1, 4) == "    " || substr(line, 1, 1) == "\t") {
      masked[++line_count] = ""
      next
    }
  }

  rendered = ""
  index_position = 1
  line_length = length(line)
  while (index_position <= line_length) {
    if (comment_open) {
      close_at = index(substr(line, index_position), "-->")
      if (close_at == 0) {
        index_position = line_length + 1
        continue
      }
      comment_open = 0
      index_position = index_position + close_at - 1 + 3
      continue
    }
    character = substr(line, index_position, 1)
    if (character == "`") {
      stop = index_position + 1
      while (substr(line, stop, 1) == "`") stop++
      ticks = stop - index_position
      was_inline = (inline_ticks != 0)
      if (!was_inline && has_closing_run(line, stop, ticks)) {
        inline_ticks = ticks
      } else if (inline_ticks == ticks) {
        inline_ticks = 0
      }
      if (!was_inline && inline_ticks == 0) rendered = rendered substr(line, index_position, stop - index_position)
      index_position = stop
      continue
    }
    if (inline_ticks == 0 && substr(line, index_position, 4) == "<!--") {
      comment_open = 1
      index_position += 4
      continue
    }
    if (inline_ticks == 0) rendered = rendered character
    index_position++
  }
  masked[++line_count] = rendered
}

END {
  index_sections()
  for (i = 1; i <= req_count; i++) {
    section_report(req_sections[i])
  }

  body = ""
  for (i = 1; i <= line_count; i++) {
    scan_line(masked[i])
    body = body masked[i] "\n"
  }
  for (i = 1; i <= negated_count; i++) {
    print "negated\t" negated_order[i] "\t" negated_trigger[negated_order[i]]
  }
  if (has_closing) print "closing"
  if (has_non_closing) print "non-closing"
  if (tolower(body) ~ /(^|[^a-z0-9_])no (linked|related) issue([^a-z0-9_]|$)/) print "no-issue"
}
'
}

section_guidance() {
  case "${1,,}" in
    summary) echo 'Describe what this PR changes and why, in a sentence or two.' ;;
    fix) echo 'State the concrete change and how it addresses the problem.' ;;
    verification) echo 'Record concrete evidence the change works (commands, gates, output).' ;;
    related) echo 'List related PRs, ADRs, or decision-log entries this PR does not close.' ;;
    *) echo 'Fill this section in.' ;;
  esac
}
