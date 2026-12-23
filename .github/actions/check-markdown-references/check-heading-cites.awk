BEGIN {
  SEP = "\037"
  BOM = "\357\273\277"
  CITE_RE = "`/?[-A-Za-z0-9._/]+\\.md` +\"[^\"]+\""
  PROSE_CITE_RE = "[-A-Za-z0-9._/]*\\/[-A-Za-z0-9._/]+\\.md \"[^\"]+\""
  nfiles = 0
  ncites = 0
  found = 0
}
NF > 0 {
  if (!($0 in pathset)) { pathset[$0] = 1; files[++nfiles] = $0 }
}
END {
  for (i = 1; i <= nfiles; i++) scan_file(files[i])
  for (i = 1; i <= ncites; i++) {
    resolved = resolve_path(cite_target[i], dirof(cite_file[i]))
    if (resolved == "") report(i, "no-file")
    else if (!anchor_ok(resolved, cite_anchor[i])) report(i, "no-anchor")
  }
  exit found ? 1 : 0
}
function report(i, reason) {
  printf "%s:%d: unresolved cite → %s \"%s\" (reason: %s)\n", \
    cite_file[i], cite_line[i], cite_target[i], cite_anchor[i], reason
  found = 1
}
function scan_file(path,   line, lineno, infence, skipnext, skipthis, tmp, fc, flen, fence_char, fence_len) {
  lineno = 0
  infence = 0
  skipnext = 0
  while ((getline line < path) > 0) {
    lineno++
    sub(/\r$/, "", line)
    if (lineno == 1 && index(line, BOM) == 1) line = substr(line, 4)
    skipthis = skipnext
    skipnext = 0
    if (index(line, "<!-- heading-cite-ignore-line -->") > 0) skipthis = 1
    else if (index(line, "<!-- heading-cite-ignore -->") > 0) skipnext = 1
    tmp = line
    sub(/^ */, "", tmp)
    fc = substr(tmp, 1, 1)
    if ((fc == "`" || fc == "~") && substr(tmp, 1, 3) == fc fc fc) {
      flen = 3
      while (substr(tmp, flen + 1, 1) == fc) flen++
      if (!infence) { infence = 1; fence_char = fc; fence_len = flen }
      else if (fc == fence_char && flen >= fence_len) infence = 0
      continue
    }
    if (infence) continue
    index_anchors(path, line)
    if (!skipthis) {
      extract_cites(path, lineno, line)
      extract_prose_cites(path, lineno, line)
    }
  }
  close(path)
}
function index_anchors(path, line,   a, rest, p) {
  a = ""
  rest = ""
  if (substr(line, 1, 1) == "#") {
    if (match(line, /^#+/) && RLENGTH <= 6 && substr(line, RLENGTH + 1, 1) == " ")
      a = trim(substr(line, RLENGTH + 2))
  } else if (match(line, /^[-*+] \*\*/)) rest = substr(line, RLENGTH + 1)
  else if (substr(line, 1, 2) == "**") rest = substr(line, 3)
  else if (substr(line, 1, 4) == "| **") rest = substr(line, 5)
  p = index(rest, "**")
  if (p > 1) a = substr(rest, 1, p - 1)
  a = normanchor(a)
  if (a != "" && !((path, a) in anchorset)) {
    anchorset[path, a] = 1
    anchorlist[path] = (path in anchorlist) ? anchorlist[path] SEP a : a
  }
}
function normanchor(s) {
  gsub(/`/, "", s)
  sub(/^[0-9]+\. /, "", s)
  sub(/\.$/, "", s)
  return s
}
function extract_cites(path, lineno, line,   work, m, t) {
  work = line
  while (match(work, CITE_RE)) {
    m = substr(work, RSTART, RLENGTH)
    work = substr(work, RSTART + RLENGTH)
    t = substr(m, 2)
    t = substr(t, 1, index(t, "`") - 1)
    sub(/^\//, "", t)
    work = add_cite_from_match(path, lineno, t, m, work)
  }
}
function extract_prose_cites(path, lineno, line,   work, m, t, sp, url_pos) {
  work = line
  while (match(work, PROSE_CITE_RE)) {
    if (RSTART > 1 && substr(work, RSTART - 1, 1) == "`") {
      work = substr(work, RSTART + RLENGTH)
      continue
    }
    m = substr(work, RSTART, RLENGTH)
    work = substr(work, RSTART + RLENGTH)
    sp = index(m, " \"")
    t = substr(m, 1, sp - 1)
    if (t ~ /^\/\//) continue
    url_pos = index(line, t " \"")
    if (url_pos > 3 && substr(line, url_pos - 3, 3) == "://") continue
    work = add_cite_from_match(path, lineno, t, m, work)
  }
}
function add_cite_from_match(path, lineno, t, m, work) {
  add_cite(path, lineno, t, quoted(m))
  while (match(work, /^ \+ "[^"]+"/)) {
    m = substr(work, RSTART, RLENGTH)
    work = substr(work, RSTART + RLENGTH)
    add_cite(path, lineno, t, quoted(m))
  }
  return work
}
function quoted(m,   q1) {
  q1 = index(m, "\"")
  return substr(m, q1 + 1, length(m) - q1 - 1)
}
function add_cite(path, lineno, t, a) {
  gsub(/\\`/, "`", a)
  ncites++
  cite_file[ncites] = path
  cite_line[ncites] = lineno
  cite_target[ncites] = t
  cite_anchor[ncites] = a
}
function resolve_path(target, dir,   key, cand, p, hits, hit, lt, lp) {
  key = dir SUBSEP target
  if (key in resolvememo) return resolvememo[key]
  cand = ""
  if (target in pathset) cand = target
  if (cand == "" && dir != "") {
    p = normpath(dir "/" target)
    if (p in pathset) cand = p
  }
  if (cand == "") {
    lt = length(target)
    hits = 0
    for (p in pathset) {
      lp = length(p)
      if (lp > lt && substr(p, lp - lt + 1) == target && substr(p, lp - lt, 1) == "/") {
        hits++
        hit = p
        if (hits > 1) break
      }
    }
    if (hits == 1) cand = hit
  }
  resolvememo[key] = cand
  return cand
}
function anchor_ok(path, a,   key, ok, la, n, arr, i, act, c) {
  a = normanchor(a)
  if ((path, a) in anchorset) return 1
  key = path SUBSEP a
  if (key in anchmemo) return anchmemo[key]
  ok = 0
  la = length(a)
  n = split((path in anchorlist) ? anchorlist[path] : "", arr, SEP)
  for (i = 1; i <= n; i++) {
    act = arr[i]
    if (length(act) > la && substr(act, 1, la) == a) {
      c = substr(act, la + 1, 1)
      if (c == " " || c == "(" || c == ":") { ok = 1; break }
    }
  }
  anchmemo[key] = ok
  return ok
}
function dirof(path) {
  if (match(path, /^.*\//)) return substr(path, 1, RLENGTH - 1)
  return ""
}
function normpath(p,   n, parts, i, m, out, stack) {
  n = split(p, parts, "/")
  m = 0
  for (i = 1; i <= n; i++) {
    if (parts[i] == "" || parts[i] == ".") continue
    if (parts[i] == "..") {
      if (m > 0) m--
      continue
    }
    stack[++m] = parts[i]
  }
  out = ""
  for (i = 1; i <= m; i++) out = (i == 1) ? stack[i] : out "/" stack[i]
  return out
}
function trim(s) {
  sub(/^[ \t]+/, "", s)
  sub(/[ \t]+$/, "", s)
  return s
}
