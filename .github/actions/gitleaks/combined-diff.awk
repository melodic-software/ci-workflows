function flush() {
  if (added) {
    printf "%s@@ -0,0 +%d,%d @@\n%s", header, line - added, added, text
    header = ""
  }
  added = 0
  text = ""
}

/^commit / { flush(); part = "message" }

/^diff --cc / {
  flush()
  part = "header"
  path = substr($0, length("diff --cc ") + 1)
  quote = path ~ /^"/ ? "\"" : ""
  path = substr(path, length(quote) + 1)
  header = "diff --git " quote "a/" path " " quote "b/" path "\n"
  next
}

/^@@@+ / {
  flush()
  part = "hunk"
  parents = index($0, " ") - 2
  match($0, /\+[0-9]+/)
  line = substr($0, RSTART + 1, RLENGTH - 1) + 0
  next
}

part == "message"

part == "header" && /^(new file mode|---|\+\+\+) / { header = header $0 "\n" }

part == "hunk" {
  origin = substr($0, 1, parents)
  if (origin ~ /^\++$/) {
    text = text "+" substr($0, parents + 1) "\n"
    added++
    line++
  } else {
    flush()
    if (origin !~ /-/) line++
  }
}

END { flush() }
