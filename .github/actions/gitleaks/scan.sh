#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --map 'path=PATH_TO_SCAN=.' \
    --map 'scan-mode=SCAN_MODE=dir' \
    --map 'log-opts=LOG_OPTS=' \
    --map 'config=CONFIG=.gitleaks.toml' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'report-format=REPORT_FORMAT=' \
    --map 'report-path=REPORT_PATH=' \
    --map 'redact=REDACT=true' \
    --map 'report-only=REPORT_ONLY=false')"
  eval "$_merged_opts"
fi

BASE_SHA="${BASE_SHA:-}"
CONFIG="${CONFIG:-}"
EVENT_NAME="${EVENT_NAME:-}"
LOG_OPTS="${LOG_OPTS:-}"
PATH_TO_SCAN="${PATH_TO_SCAN:-}"
REDACT="${REDACT:-}"
REPORT_FORMAT="${REPORT_FORMAT:-}"
REPORT_ONLY="${REPORT_ONLY:-false}"
REPORT_PATH="${REPORT_PATH:-}"
SCAN_MODE="${SCAN_MODE:-}"
# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"

workspace="$(realpath -e -- "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}")" || {
  echo '::error::gitleaks: workspace cannot be resolved'
  exit 2
}
require_within_workspace() {
  [[ "$1" == "$workspace" || "$1" == "$workspace/"* ]] && return 0
  echo "::error::gitleaks: $2 must resolve inside GITHUB_WORKSPACE: $3"
  exit 2
}

if [[ -n "${BASE_SETTINGS:-}" ]]; then
  REPORT_FORMAT=''
  REPORT_PATH=''
fi
given_config="$CONFIG"
standards_check_base "$CONFIG" .gitleaks.toml .gitleaks.toml
CONFIG="$(standards_config "$CONFIG" .gitleaks.toml .gitleaks.toml)"
if [[ ! -f "$CONFIG" || -L "$CONFIG" ]]; then
  echo "::error::gitleaks: config must be a regular, non-symlink file: $CONFIG"
  exit 2
fi
resolved_config="$(realpath -e -- "$CONFIG")"
if [[ "$CONFIG" == "$given_config" ]]; then
  require_within_workspace "$resolved_config" config "$CONFIG"
fi
if [[ ! -e "$PATH_TO_SCAN" || -L "$PATH_TO_SCAN" ]]; then
  echo "::error::gitleaks: scan path must exist and cannot be a symlink: $PATH_TO_SCAN"
  exit 2
fi
resolved_scan="$(realpath -e -- "$PATH_TO_SCAN")"
require_within_workspace "$resolved_scan" 'scan path' "$PATH_TO_SCAN"

case "$SCAN_MODE" in
  dir | git) ;;
  *)
    echo "::error::gitleaks: invalid scan-mode '$SCAN_MODE' (expected dir or git)"
    exit 2
    ;;
esac

if [[ "$SCAN_MODE" == git ]]; then
  if ! shallow_repository="$(git -C "$resolved_scan" rev-parse --is-shallow-repository)"; then
    echo '::error::gitleaks: git scan path must be a valid, inspectable Git worktree or repository'
    exit 2
  fi
  case "$shallow_repository" in
    false) ;;
    true)
      echo '::error::gitleaks: git scan requires a non-shallow local repository; check out with fetch-depth: 0'
      exit 2
      ;;
    *)
      echo '::error::gitleaks: Git returned an unexpected shallow-repository result'
      exit 2
      ;;
  esac
fi

case "$REDACT" in
  true | false) ;;
  *)
    echo "::error::gitleaks: redact must resolve to true or false"
    exit 2
    ;;
esac
if [[ "$REDACT" == false ]]; then
  echo "::notice::gitleaks: redact=false is deprecated and ignored; secret values are always redacted."
fi

case "$REPORT_ONLY" in
  false) ;;
  true)
    if [[ "$SCAN_MODE" != git || -n "${REPORT_FORMAT// /}" || -n "${REPORT_PATH// /}" ]]; then
      echo '::error::gitleaks: report-only needs scan-mode git and no report-format or report-path'
      exit 2
    fi
    ;;
  *)
    echo '::error::gitleaks: report-only must resolve to true or false'
    exit 2
    ;;
esac

if [[ -n "${REPORT_FORMAT// /}" || -n "${REPORT_PATH// /}" ]]; then
  if [[ -z "${REPORT_FORMAT// /}" || -z "${REPORT_PATH// /}" ]]; then
    echo "::error::gitleaks: report-format and report-path must be supplied together"
    exit 2
  fi
  case "$REPORT_FORMAT" in
    json | csv | junit | sarif | template) ;;
    *)
      echo "::error::gitleaks: unsupported report-format '$REPORT_FORMAT'"
      exit 2
      ;;
  esac
  if [[ -e "$REPORT_PATH" || -L "$REPORT_PATH" ]]; then
    echo "::error::gitleaks: refusing to overwrite an existing report path: $REPORT_PATH"
    exit 2
  fi
  report_parent_input="$(dirname -- "$REPORT_PATH")"
  if [[ -L "$report_parent_input" ]]; then
    echo "::error::gitleaks: report parent cannot be a symlink: $REPORT_PATH"
    exit 2
  fi
  report_parent="$(realpath -e -- "$report_parent_input")" || {
    echo "::error::gitleaks: report parent cannot be resolved: $REPORT_PATH"
    exit 2
  }
  require_within_workspace "$report_parent" 'report path' "$REPORT_PATH"
fi

merge_selection=()
args=("$SCAN_MODE" "$PATH_TO_SCAN")
if [[ "$SCAN_MODE" == git ]]; then
  commits=''
  if [[ -z "${LOG_OPTS// /}" ]]; then
    case "$EVENT_NAME" in
      pull_request | pull_request_target | merge_group)
        if [[ ! "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
          echo "::error::gitleaks: $EVENT_NAME event has no valid base SHA to scope the scan"
          exit 2
        fi
        commits="$BASE_SHA..HEAD"
        # pull_request_target checks out the base by default, leaving an empty range:
        # https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target
        if ! commit_count="$(git -C "$resolved_scan" rev-list --count "$commits")" || ((commit_count == 0)); then
          echo "::error::gitleaks: $commits selects no commits; check out the pull request head"
          exit 2
        fi
        LOG_OPTS="$commits"
        ;;
      schedule | workflow_dispatch) LOG_OPTS=--all ;;
      *) LOG_OPTS=HEAD ;;
    esac
  fi
  if [[ -n "$commits" || ("${RUNNER_OS:-}" != Windows && " $LOG_OPTS " != *' --first-parent '*) ]]; then
    read -ra merge_selection <<<"$LOG_OPTS"
    LOG_OPTS="--remerge-diff $LOG_OPTS"
  fi
  args+=("--log-opts=$LOG_OPTS")
fi
args+=(--config "$CONFIG" --no-banner --redact)
scratch="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/gitleaks.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
findings_status=1
if [[ "$REPORT_ONLY" == true ]]; then
  findings_status=0
  REPORT_FORMAT=json
  REPORT_PATH="$scratch/report.json"
  args+=(--exit-code "$findings_status")
elif [[ -z "${REPORT_FORMAT// /}" ]]; then
  REPORT_FORMAT=sarif
  REPORT_PATH="$scratch/report.sarif"
fi
args+=(--report-format "$REPORT_FORMAT" --report-path "$REPORT_PATH")

scan=(timeout --kill-after=10s "${TIME_LIMIT:?TIME_LIMIT is required}" gitleaks "${args[@]}")
watch_git=false
if [[ "$SCAN_MODE" == git && "${RUNNER_OS:-}" != Windows ]]; then
  watch_git=true
  mkdir -- "$scratch/bin"
  cp -- "$(dirname -- "${BASH_SOURCE[0]}")/git-shim.sh" "$scratch/bin/git"
  cp -- "$(dirname -- "${BASH_SOURCE[0]}")/combined-diff.awk" "$scratch/bin/"
  chmod +x -- "$scratch/bin/git"
  scan=(env "PATH=$scratch/bin:$PATH" "REAL_GIT=$(command -v git)" "GIT_LOG_STATUS_FILE=$scratch/git-log-status" "${scan[@]}")
fi

git_log_errors="$scratch/git-log-status.stderr"
print_git_log_errors() {
  [[ -s "$git_log_errors" ]] || return 0
  tr '\r' '\n' <"$git_log_errors" | sed -e 's/##\[/## [/g' -e 's/^/[git] /' >&2
}
partial_clone_fix=''
if [[ "$SCAN_MODE" == git ]] && git -C "$resolved_scan" config --get-regexp '^remote\..*\.partialclonefilter$' >/dev/null; then
  partial_clone_fix="This is a partial clone, so git downloads old file contents during the scan. Fix: run the download-full-history action with full-blobs: 'true' before this scan."
fi
fail_unread_history() {
  local fix='Fix: run it again on a fresh checkout. If that fails too, run git fsck in a full clone.'
  echo "::error::gitleaks did not read the whole history (git exit $1), so the scan proves nothing. ${partial_clone_fix:-$fix} Not a fix: narrowing log-opts or skipping the scan."
  exit 2
}
fail_time_limit() {
  local scanned="$PATH_TO_SCAN"
  local fix='Fix: take large generated files (build output, dependencies, data dumps) out of the working tree and your unmerged commits. If there are none, open an issue in melodic-software/ci-workflows with a link to this run.'
  if [[ "$SCAN_MODE" == git ]]; then
    scanned="$LOG_OPTS in $PATH_TO_SCAN"
    fix="${partial_clone_fix:-$fix}"
  fi
  echo "::error::gitleaks: stopped after $TIME_LIMIT without finishing the scan of $scanned, so it proves nothing. $fix Not a fix: raising the limit, narrowing log-opts, excluding paths, skipping the scan or rewriting merged history."
  exit 124
}
if ((${#merge_selection[@]} > 0)) && [[ -n "$partial_clone_fix" ]]; then
  download_status=0
  timeout --kill-after=10s "$TIME_LIMIT" bash "$(dirname -- "${BASH_SOURCE[0]}")/download-merge-inputs.sh" \
    "$resolved_scan" "${merge_selection[@]}" 2>"$git_log_errors" || download_status=$?
  if ((download_status != 0)); then
    print_git_log_errors
    if ((download_status == 124)); then fail_time_limit; fi
    fail_unread_history "$download_status"
  fi
fi

status=0
if [[ "$REPORT_ONLY" == true ]]; then
  "${scan[@]}" >"$scratch/log" 2>&1 || status=$?
  cat -- "$scratch/log"
else
  "${scan[@]}" || status=$?
fi

git_status=unknown
if [[ -s "$scratch/git-log-status" ]]; then git_status="$(<"$scratch/git-log-status")"; fi
if [[ "$git_status" != 0 ]] || ((status != 0 && status != findings_status)); then print_git_log_errors; fi

if ((status == 124)); then fail_time_limit; fi

if ((status != 0 && status != findings_status)); then
  echo "::error::gitleaks failed before completing a trustworthy scan (exit $status)."
  exit "$status"
fi

if [[ "$watch_git" == true && ("$status" == 0 || "$REPORT_ONLY" == true) ]]; then
  if [[ "$git_status" != 0 ]]; then fail_unread_history "$git_status"; fi
fi

if [[ -n "${REPORT_PATH// /}" ]]; then
  if [[ ! -f "$REPORT_PATH" || -L "$REPORT_PATH" ]]; then
    echo "::error::gitleaks did not produce a regular report file: $REPORT_PATH"
    exit 2
  fi
  case "$REPORT_FORMAT" in
    json)
      jq -e 'type == "array"' "$REPORT_PATH" >/dev/null 2>&1 || {
        echo "::error::gitleaks produced invalid JSON results."
        exit 2
      }
      ;;
    sarif)
      jq -e '
      .version == "2.1.0"
      and ((.runs | type) == "array")
      and ((.runs | length) > 0)
      and all(.runs[]; (type == "object") and ((.results | type) == "array"))
    ' "$REPORT_PATH" >/dev/null 2>&1 || {
        echo "::error::gitleaks produced invalid SARIF results."
        exit 2
      }
      if ((status == 1)); then
        jq -r -f "$(dirname -- "${BASH_SOURCE[0]}")/annotations.jq" "$REPORT_PATH"
      fi
      ;;
    *)
      if [[ ! -s "$REPORT_PATH" ]]; then
        echo "::error::gitleaks produced an empty $REPORT_FORMAT report."
        exit 2
      fi
      ;;
  esac
fi

if [[ "$REPORT_ONLY" == true ]]; then
  bash "$(dirname -- "${BASH_SOURCE[0]}")/summarize.sh" "$REPORT_PATH" "$scratch/log"
fi

if [[ "$SCAN_MODE" == dir ]] && ((status == 1)); then
  echo "::error title=Secret in a file::gitleaks: a file here holds a secret; the findings of this scan name the rule, file and line. Fix: revoke the secret first, because anyone who can read the repository can read it. Then remove it from the file and from your unmerged commits. Only if the value is not a secret, add <file>:<rule>:<line> to .gitleaksignore with '# false-positive: <why>: <link to the evidence>' directly above it. Not a fix: deleting the line without revoking the secret, or changing .gitleaks.toml."
fi

exit "$status"
