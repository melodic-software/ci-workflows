#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

RULES="${STANDARDS_DIR:?name a checkout of melodic-software/standards}/components/lefthook/guardrails/gitleaks-content.toml"
FOUND_STATUS=99
MAX_HITS_SHOWN=20

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -- "$work/files"

read -ra excludes <<<"${EXCLUDE:-}"
git ls-files -z -- . "${excludes[@]}" >"$work/names"
git checkout-index -z --stdin --prefix="$work/files/" <"$work/names"

printf '%s' '{{range .}}{{.File}}:{{.StartLine}}{{"\x00"}}{{end}}' >"$work/report.tmpl"
status=0
(
  cd -- "$work/files"
  gitleaks dir . --config "$RULES" --enable-rule path-home-folder --ignore-gitleaks-allow --max-decode-depth 0 \
    --no-banner --redact --log-level error --exit-code "$FOUND_STATUS" \
    --report-format template --report-template "$work/report.tmpl" --report-path "$work/report"
) || status=$?
if ((status != 0 && status != FOUND_STATUS)); then
  echo "::error::check-machine-paths: gitleaks exited $status before it had read every file, so no code was judged. Fix: correct the cause that gitleaks names above, then run the job again. Not a fix: turning this check off." >&2
  exit 1
fi
echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"

if ((status == 0)); then
  echo "No home folder of one person found."
  exit 0
fi

sort -z -u -t : -k 1,1 -k 2,2n -- "$work/report" >"$work/hits"
mapfile -d '' -t hits <"$work/hits"
echo "Home folder of one person found:" >&2
print_names "${hits[@]:0:MAX_HITS_SHOWN}" >&2
if ((${#hits[@]} > MAX_HITS_SHOWN)); then
  echo "showing $MAX_HITS_SHOWN of ${#hits[@]}" >&2
fi
echo "::error::check-machine-paths: each file and line above holds the home folder of one person, which exists on that person's machine only. Fix: use a path relative to the repository, a variable such as \$HOME, or a placeholder such as <user>. Not a fix: splitting or escaping the path to dodge the rule, or excluding the file." >&2
exit 1
