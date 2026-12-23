#!/usr/bin/env bash
# shellcheck shell=bash
# Exit 0 passes, 1 is a finding or a check failure, 2 is a tool or input failure.
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map 'paths=PATHS=.' \
    --map 'fail-on-severity=FAIL_ON_SEVERITY=low' \
    --map 'config=CONFIG=' \
    --map 'persona=PERSONA=regular' \
    --map 'degraded-fails=DEGRADED_FAILS=false')"
  eval "$_merged_opts"
fi

readonly online_audits='impostor-commit, known-vulnerable-actions and ref-confusion'

ZIZMOR="${ZIZMOR:?run.sh: ZIZMOR (the verified binary) is required}"
VERSION="${VERSION:?run.sh: VERSION is required}"
PATHS="${PATHS:-}"
FAIL_ON_SEVERITY="${FAIL_ON_SEVERITY:?run.sh: FAIL_ON_SEVERITY is required}"
CONFIG="${CONFIG:-}"
PERSONA="${PERSONA:-regular}"
DEGRADED_FAILS="${DEGRADED_FAILS:-false}"
ANNOTATE_FILES="${ANNOTATE_FILES:-true}"
ANNOTATE_REPOSITORY="${ANNOTATE_REPOSITORY:-}"
token="${ZIZMOR_TOKEN:-}"
unset ZIZMOR_TOKEN

started=$SECONDS
audits=online
findings=0
result=error

summary() {
  echo "zizmor summary: findings=$findings threshold=$FAIL_ON_SEVERITY audits=$audits duration=$((SECONDS - started))s result=$result"
  echo "result=$result" >>"${GITHUB_OUTPUT:-/dev/null}"
}
trap summary EXIT

input_error() {
  echo "::error title=zizmor input::$1"
  exit 2
}

case "$FAIL_ON_SEVERITY" in
  never | low | medium | high) ;;
  *) input_error "fail-on-severity must be never, low, medium or high, got '$FAIL_ON_SEVERITY'" ;;
esac
case "$PERSONA" in
  regular | pedantic | auditor) ;;
  *) input_error "persona must be regular, pedantic or auditor, got '$PERSONA'" ;;
esac
case "$DEGRADED_FAILS" in
  true | false) ;;
  *) input_error "degraded-fails must be true or false, got '$DEGRADED_FAILS'" ;;
esac
case "$ANNOTATE_FILES" in
  true | false) ;;
  *) input_error "ANNOTATE_FILES must be true or false, got '$ANNOTATE_FILES'" ;;
esac
if [[ -n "$CONFIG" && ! -f "$CONFIG" ]]; then
  input_error "config $CONFIG does not exist"
fi
if [[ -z "$token" ]]; then
  input_error 'token is empty; zizmor refuses an empty GitHub token'
fi

actual_version=$("$ZIZMOR" --version)
if [[ "$actual_version" != "zizmor $VERSION" ]]; then
  input_error "expected zizmor $VERSION, got $actual_version"
fi

read -r -a raw_targets <<<"${PATHS//$'\n'/ }"
targets=()
for target in "${raw_targets[@]}"; do
  if [[ "$target" == .github/actions && ! -d "$target" ]]; then
    continue
  fi
  targets+=("$target")
done
if ((${#targets[@]} == 0)); then
  input_error 'paths must name at least one input'
fi
for target in "${targets[@]}"; do
  if [[ -d "$target" ]] && ! git -C "$target" rev-parse --git-dir >/dev/null 2>&1; then
    input_error "the audit reads tracked files, and $target is not in a Git checkout"
  fi
done

# zizmor's own directory walk skips what ignore files hide, so the files it would collect are passed by name: https://docs.zizmor.sh/usage/#input-collection
collected() {
  local target=$1 prefix=${1%/}/ within=${1%/}/ kinds top file LC_ALL=C
  if [[ ! -d "$target" ]]; then
    printf '%s\0' "$target"
    return
  fi
  [[ "$target" == . ]] && prefix=
  kinds='(^|/)(\.github/workflows/[^/]+\.ya?ml|dependabot\.ya?ml|\.pre-commit-(config|hooks)\.yaml|action\.ya?ml)$'
  top=$(git -C "$target" rev-parse --show-toplevel)
  if [[ "$top" == "$(cd -- "$target" && pwd -P)" ]]; then
    within=
    kinds='^(\.github/(workflows/[^/]+|dependabot)\.ya?ml|\.pre-commit-(config|hooks)\.yaml)$|(^|/)action\.ya?ml$'
  fi
  git -C "$target" ls-files -z | while IFS= read -r -d '' file; do
    [[ "$within$file" =~ $kinds ]] || continue
    printf '%s\0' "$prefix$file"
  done
}

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zizmor.XXXXXX")
trap 'rm -rf -- "$work"; summary' EXIT
mkdir -- "$work/cache"

for target in "${targets[@]}"; do collected "$target"; done | LC_ALL=C sort -zu >"$work/inputs"
mapfile -d '' -t inputs <"$work/inputs"
if ((${#inputs[@]} == 0)); then
  input_error "paths (${targets[*]}) holds no tracked workflow, action, Dependabot or pre-commit file, so nothing is audited. Fix: correct paths, or add the file to Git. Not a fix: removing the audit"
fi

args=(--format=json-v1 --strict-collection "--persona=$PERSONA" --color=never --no-progress
  "--cache-dir=$work/cache")
if [[ -n "$CONFIG" ]]; then
  args+=("--config=$CONFIG")
fi

audit() {
  local name=$1
  shift
  status=0
  GH_TOKEN="$token" "$ZIZMOR" "${args[@]}" "$@" -- "${inputs[@]}" \
    >"$work/$name.json" 2>"$work/$name.err" || status=$?
  cat -- "$work/$name.err" >&2
}

# zizmor retries 408, 429 and 5xx itself and sets no request timeout: https://github.com/zizmorcore/zizmor/blob/main/crates/zizmor/src/github.rs
classify() {
  local text code cause
  text=$(<"$1")
  cause=$(sed -nE 's/^ +[0-9]+: //p' <<<"$text" | tail -n 1)
  code=$(sed -nE 's/^ +[0-9]+: HTTP status (client|server) error \(([0-9]{3})[ )].*/\2/p' <<<"$text" | head -n 1)
  if [[ "$text" != *'request error while accessing GitHub API'* ]]; then
    printf 'fail\tzizmor failed without a GitHub API error\n'
  elif [[ "$code" == 429 || "$code" == 5[0-9][0-9] ]]; then
    printf 'rerun\tthe GitHub API returned HTTP %s\n' "$code"
  elif [[ -n "$code" ]]; then
    printf 'fail\tthe GitHub API returned HTTP %s\n' "$code"
  elif [[ "$text" != *'error sending request for url'* ]]; then
    printf 'fail\tthe GitHub API request failed: %s\n' "$cause"
  elif grep -qiE '^ +[0-9]+: .*(dns error|certificate|tls|ssl|handshake)' <<<"$text"; then
    printf 'fail\tthe GitHub API connection failed: %s\n' "$cause"
  elif [[ "$cause" =~ ^(Cache\ error:\ )*error\ sending\ request\ for\ url\ \([^\)]*\)$ ]]; then
    printf 'rerun\tno response from the GitHub API: the connection closed before a response\n'
  elif grep -qE '^ +[0-9]+: tcp connect error$' <<<"$text"; then
    printf 'rerun\tno response from the GitHub API: %s\n' "$cause"
  else
    printf 'fail\tthe GitHub API request failed: %s\n' "$cause"
  fi
}

audit online
run=online
# An outage reruns offline and passes with an error line so outages stop blocking our PRs; degraded-fails
# fails it instead (fork PRs, the daily sweep): https://github.com/melodic-software/ci-workflows/blob/main/README.md#actions
if ((status == 1)) && [[ ! -s "$work/online.json" ]]; then
  IFS=$'\t' read -r verdict reason < <(classify "$work/online.err")
  if [[ "$verdict" != rerun ]]; then
    echo "::error title=zizmor failed::$reason; results are not trusted"
    exit 2
  fi
  echo "zizmor: online audits failed, rerunning offline: $reason"
  audits=degraded
  run=offline
  audit offline --no-online-audits
  echo "::error title=zizmor online audits not run::$reason; $online_audits did not run"
fi

case "$status" in
  0 | 11 | 12 | 13 | 14) ;;
  *)
    echo "::error title=zizmor failed::zizmor exited $status; results are not trusted"
    exit 2
    ;;
esac
if ! jq -e 'type == "array"' "$work/$run.json" >/dev/null 2>&1; then
  echo '::error title=zizmor failed::zizmor did not print a json-v1 findings array; results are not trusted'
  exit 2
fi

# Workflow-command escaping: https://github.com/actions/toolkit/blob/main/packages/core/src/command.ts
jq -r --arg annotate "$ANNOTATE_FILES" --arg repository "$ANNOTATE_REPOSITORY" '
  def data: gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A");
  def property: data | gsub(":"; "%3A") | gsub(","; "%2C");
  .[]
  | select(.ignored | not)
  | ((.locations | map(select(.symbolic.kind == "Primary"))) + .locations)[0] as $at
  | ($at.symbolic.key.Local.verbatim_path // "") as $path
  | ($at.concrete.location.start_point.row + 1) as $line
  | "zizmor \(.ident) (\(.determinations.severity | ascii_downcase))" as $title
  | "::error "
    + if $path == "" then "title=\($title | property)"
      elif $annotate == "true" then "file=\($path | property),line=\($line),title=\($title | property)"
      else "title=\("\($title) \($repository):\($path):\($line)" | property)" end
    + "::\("\(.desc) \(.url)" | data)"
' "$work/$run.json"
findings=$(jq '[.[] | select(.ignored | not)] | length' "$work/$run.json")

blocking=false
case "$FAIL_ON_SEVERITY" in
  low) ((status >= 11)) && blocking=true ;;
  medium) ((status >= 13)) && blocking=true ;;
  high) ((status == 14)) && blocking=true ;;
  *) ;;
esac

reason_less() {
  awk '
    function bare(line,    rest) {
      if (!match(line, /#.*zizmor:[ \t]*ignore\[[^]]*\]/)) return ""
      rest = substr(line, RSTART + RLENGTH)
      rules = substr(line, RSTART, RLENGTH)
      sub(/.*ignore\[/, "", rules)
      sub(/\]$/, "", rules)
      if (rest ~ /^[ \t]+[^ \t]/) {
        sub(/^[ \t]+/, "", rest)
        sub(/[ \t]+$/, "", rest)
        if (rest !~ /^v?[0-9]+(\.[0-9]+)*$/ && !(rest ~ /^[0-9a-f]+$/ && length(rest) >= 7 && length(rest) <= 40)) return ""
      }
      return rules
    }
    {
      found = bare($0)
      if (found != "" && !(previous_comment && !previous_bare)) print FNR "\t" found
      previous_comment = ($0 ~ /^[ \t]*#/)
      previous_bare = (found != "")
    }
  ' "$1"
}

escape_property() {
  local value=${1//%/%25}
  value=${value//$'\r'/%0D}
  value=${value//$'\n'/%0A}
  value=${value//:/%3A}
  printf '%s' "${value//,/%2C}"
}

reasons_missing=0
for file in "${inputs[@]}"; do
  while IFS=$'\t' read -r line rules; do
    if [[ "$ANNOTATE_FILES" == true ]]; then
      where="file=$(escape_property "$file"),line=$line,title=zizmor ignore without a reason"
    else
      where="title=zizmor ignore without a reason $(escape_property "$ANNOTATE_REPOSITORY:$file:$line")"
    fi
    echo "::error $where::$rules needs a reason after ] or on the line above"
    reasons_missing=$((reasons_missing + 1))
  done < <(reason_less "$file")
done

if [[ "$blocking" == true || "$reasons_missing" -gt 0 ]]; then
  result=findings
  exit 1
fi
if [[ "$audits" == degraded && "$DEGRADED_FAILS" == true ]]; then
  echo '::error title=zizmor degraded run::degraded-fails is set, so a run without the online audits fails'
  result=degraded
  exit 1
fi
result=pass
