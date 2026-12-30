#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

RULES="${STANDARDS_DIR:?name a checkout of melodic-software/standards}/components/lefthook/guardrails/gitleaks-content.toml"
[[ "$RULES" == /* ]] || RULES="$PWD/$RULES"
FOUND_STATUS=99
MAX_HITS_SHOWN=20

not_judged() {
  echo "::error::check-machine-paths: $1, so no code was judged. Fix: correct the cause named above, then run the job again. Not a fix: turning this check off." >&2
  exit 1
}

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
# Why: gitleaks obeys a .gitleaksignore at the root of what it scans, so the repository is one folder below.
mkdir -p -- "$work/scan/repository"

copy_tracked_files() {
  local name
  local -a excludes
  read -ra excludes <<<"${EXCLUDE:-}"
  git ls-files -z -- . "${excludes[@]}" >"$work/tracked" || return
  while IFS= read -r -d '' name; do
    [[ ! -f "$name" || -L "$name" ]] || printf './%s\0' "$name"
  done <"$work/tracked" >"$work/names"
  tar --null -c -T "$work/names" -f "$work/files.tar" && tar -x -f "$work/files.tar" -C "$work/scan/repository"
}
# shellcheck disable=SC2310 # a failed step returns its status, and the caller stops
copy_tracked_files || not_judged 'the tracked files could not be read'

printf '%s' '{{range .}}{{.StartLine}}:{{.File}}{{"\x00"}}{{end}}' >"$work/report.tmpl"
status=0
(
  cd -- "$work/scan"
  gitleaks dir . --config "$RULES" --enable-rule path-home-folder --ignore-gitleaks-allow --max-decode-depth 0 \
    --no-banner --redact --log-level error --exit-code "$FOUND_STATUS" \
    --report-format template --report-template "$work/report.tmpl" --report-path "$work/report"
) || status=$?
((status == 0 || status == FOUND_STATUS)) || not_judged "gitleaks exited $status before it had read every file"
echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"

if ((status == 0)); then
  echo "No home folder of one person found."
  exit 0
fi

sort -z -u -t : -k 2 -k 1,1n -- "$work/report" >"$work/hits"
hits=()
while IFS= read -r -d '' hit; do
  file="${hit#*:}"
  hits+=("${file#repository/}:${hit%%:*}")
done <"$work/hits"
echo "Home folder of one person found:" >&2
print_names "${hits[@]:0:MAX_HITS_SHOWN}" >&2
if ((${#hits[@]} > MAX_HITS_SHOWN)); then
  echo "showing $MAX_HITS_SHOWN of ${#hits[@]}" >&2
fi
echo "::error::check-machine-paths: each file and line above holds the home folder of one person, which exists on that person's machine only. Fix: use a path relative to the repository, a variable such as \$HOME, or a placeholder such as <user>. Not a fix: splitting or escaping the path to dodge the rule, or excluding the file." >&2
exit 1
