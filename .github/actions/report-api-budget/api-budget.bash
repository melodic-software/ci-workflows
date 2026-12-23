# shellcheck shell=bash

API_BUDGET_ROUTE='function api_words(   w, i, n) {
    if (api_words_read) return
    n = split("api v3 repos orgs users user installation app graphql pulls issues comments reviews requested_reviewers git refs ref heads tags trees blobs commits compare merges merge check-runs check-suites statuses status labels assignees milestones events timeline actions runs jobs attempts artifacts logs rerun rerun-failed-jobs workflows dispatches variables secrets contents branches protection rules rulesets collaborators permission teams members hooks deployments environments releases search code reactions files rate_limit annotations repositories installations access_tokens pending_deployments cancel update-branch dismissals readme matching-refs languages notifications", w, " ")
    for (i = 1; i <= n; i++) API_WORD[w[i]] = 1
    API_WORD["{n}"] = API_WORD["{sha}"] = API_WORD["{repo}"] = API_WORD["{x}"] = 1
    api_words_read = 1
  }
  function api_hex(seg) { return length(seg) >= 7 && seg ~ /^[0-9A-Fa-f]+$/ }
  function api_route_ok(r,   n, s, i) {
    if (r == "graphql" || r == "other") return 1
    if (r == "" || length(r) > 80) return 0
    api_words()
    n = split(r, s, "/")
    for (i = 1; i <= n; i++) if (!(s[i] in API_WORD) && !(i > 1 && s[i - 1] == "workflows" && s[i] ~ /^[a-z0-9][a-z0-9_-]*\.ya?ml$/)) return 0
    return 1
  }
  function api_route(u,   n, s, i, seg, out, tail, name, host, rest) {
    api_words()
    sub(/[?#].*$/, "", u)
    if (u ~ /^[A-Za-z][A-Za-z0-9+.-]*:\/\//) {
      rest = u
      sub(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "", rest)
      host = rest
      sub(/\/.*$/, "", host)
      sub(/^[^\/]*/, "", rest)
      if (tolower(host) != "api.github.com" && tolower(host) != "uploads.github.com" && rest !~ /^\/api\//) return "other"
      u = rest
    }
    sub(/^\/+/, "", u)
    sub(/^api\/(v3\/)?/, "", u)
    sub(/\/+$/, "", u)
    if (u == "graphql") return "graphql"
    if (u == "") return "other"
    n = split(u, s, "/")
    out = ""
    tail = name = 0
    for (i = 1; i <= n; i++) {
      seg = s[i]
      if (tail || name) { seg = (seg ~ /^[0-9]+$/) ? "{n}" : api_hex(seg) ? "{sha}" : "{x}"; name = 0 }
      else if (i == 2 && s[1] == "repos" && n >= 3) { seg = "{repo}"; i++ }
      else if (seg ~ /^[0-9]+$/) seg = "{n}"
      else if (api_hex(seg)) seg = "{sha}"
      else if (!(seg in API_WORD) || seg ~ /^(api|v3|graphql|[{].*)$/) seg = "{x}"
      else if (seg ~ /^(contents|ref|refs|matching-refs|readme|compare|trees)$/) tail = 1
      else if (seg ~ /^(labels|branches|tags|users|orgs|teams|members|collaborators|assignees|environments|secrets|variables|workflows|commits|blobs|statuses|releases)$/) name = 1
      out = out (out == "" ? "" : "/") seg
    }
    return length(out) > 80 ? "other" : out
  }'

api_budget_read() {
  local state=${RUNNER_TEMP:-}/api-budget/${1:-} lines
  if [[ -z ${RUNNER_TEMP:-} || ! ${1:-} =~ ^[a-z][a-z0-9-]{0,39}$ ]] || ! mkdir -p "${state%/*}" 2>/dev/null; then
    state=/dev/null
  fi
  lines=$(awk -v state="$state" -v route="${3:-other}" "$API_BUDGET_ROUTE"'
    function val(k, re) { return (k in h && h[k] ~ re) ? h[k] : "na" }
    function flush() {
      if (!api_route_ok(route)) route = "other"
      printf "%s %s %s %s %s %s %s\n", status, val("limit", "^[0-9]+$"), val("remaining", "^[0-9]+$"),
        val("used", "^[0-9]+$"), val("reset", "^[0-9]+$"), val("resource", "^[a-z_]+$"), route >>state
      close(state)
      print NR
      done = 1
      exit
    }
    NR == 1 && !/^HTTP\/[0-9.]+ [0-9][0-9][0-9]/ { print 0; done = 1; exit }
    NR == 1 { status = $2; next }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line == "") flush()
      if (tolower(line) ~ /^x-ratelimit-(limit|remaining|used|reset|resource):/) {
        k = tolower(line); sub(/^x-ratelimit-/, "", k); sub(/:.*/, "", k)
        v = line; sub(/^[^:]*:[ \t]*/, "", v)
        h[k] = v
      }
    }
    END { if (!done && NR) flush(); if (!done) print 0 }
  ' "$2") || lines=0
  tail -n +"$((${lines:-0} + 1))" "$2"
}

api_budget_emit_calls() {
  local token file
  for token; do
    file=${RUNNER_TEMP:-}/api-budget/$token
    [[ -n ${RUNNER_TEMP:-} && $token =~ ^[a-z][a-z0-9-]{0,39}$ && -s $file ]] || continue
    awk '$1 != 304 { n++ } $1 == 304 { m++ } $6 == "graphql" || $2 == "graphql" { g++ }
      END {
        if (n + m + g == 0) exit
        printf "api-calls %s=%d", token, n
        if (m > 0) printf " not-modified=%d", m
        if (g > 0) printf " graphql=%d", g
        printf "\n"
      }' token="$token" "$file"
  done
  return 0
}

api_budget_emit_routes() {
  local token file
  for token; do
    file=${RUNNER_TEMP:-}/api-budget/$token
    [[ -n ${RUNNER_TEMP:-} && $token =~ ^[a-z][a-z0-9-]{0,39}$ && -s $file ]] || continue
    awk "$API_BUDGET_ROUTE"' $1 == 304 { next }
      { r = "other" }
      $1 == "request" && NF >= 2 { r = $NF }
      $1 != "request" && NF == 7 { r = $7 }
      { if (!api_route_ok(r)) r = "other"; n[r]++ }
      END { for (r in n) print n[r], r }' "$file" | LC_ALL=C sort -k1,1nr -k2,2 |
      awk -v head="api-routes $token" '
        { add = " " $2 "=" $1 }
        !full && NR <= 15 && length(head line add) + 16 <= 1000 { line = line add; next }
        { full = 1; rest += $1 }
        END {
          if (!NR) exit
          if (rest > 0) printf "%s%s rest=%d\n", head, line, rest
          else printf "%s%s\n", head, line
        }'
  done
  return 0
}

api_budget_emit() {
  local token file where workflow=${GITHUB_WORKFLOW_REF:-}
  workflow=${workflow%%@*}
  workflow=${workflow#*/*/}
  where="workflow=${workflow:-na} job=${GITHUB_JOB:-na} run=${GITHUB_RUN_ID:-na} attempt=${GITHUB_RUN_ATTEMPT:-na}"
  for token; do
    file=${RUNNER_TEMP:-}/api-budget/$token
    [[ -n ${RUNNER_TEMP:-} && -s $file ]] || continue
    awk -v token="$token" -v where="$where" '
      NF == 6 || NF == 7 { n++; s[n] = $1; l[n] = $2; r[n] = $3; u[n] = $4; t[n] = $5; res[n] = $6 }
      function line(i,   j, cost) {
        cost = "na"
        if (u[i] != "na" && t[i] != "na") {
          for (j = 1; j < i; j++) if (t[j] == t[i] && res[j] == res[i] && u[j] != "na") break
          if (j < i && u[i] + 0 >= u[j] + 0) cost = u[i] - u[j]
        }
        printf "api-budget: token=%s %s limit=%s remaining=%s used=%s reset=%s resource=%s cost=%s\n",
          token, where, l[i], r[i], u[i], t[i], res[i], cost
      }
      END {
        for (i = 1; i <= n; i++) last[res[i]] = i
        for (i = 1; i <= n; i++) if ((s[i] == 403 || s[i] == 429) && last[res[i]] != i) line(i)
        for (i = 1; i <= n; i++) if (last[res[i]] == i && res[i] != "core") line(i)
        if ("core" in last) line(last["core"])
      }' "$file"
  done
  return 0
}
