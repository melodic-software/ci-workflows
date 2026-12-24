#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

CHECKS="${CHECKS:-auto}"
MODE="${MODE:-enforcing}"
SQRUFF_VERSION="${SQRUFF_VERSION:-0.45.0}"
SQRUFF_SHA256="${SQRUFF_SHA256:-}"
SQRUFF_SHA256_ARM64="${SQRUFF_SHA256_ARM64:-}"
SHARED_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../_shared" && pwd)"

case "$MODE" in
  enforcing | advisory) ;;
  *)
    echo "::error title=check-estate-extras::mode must be enforcing or advisory, got '$MODE'"
    exit 2
    ;;
esac

level="error"
[[ "$MODE" == "advisory" ]] && level="warning"

declare -a selected=()
if [[ "$CHECKS" == "auto" ]]; then
  selected=(awk sql systemd)
else
  read -r -a selected <<<"${CHECKS//,/ }"
fi

for item in "${selected[@]}"; do
  case "$item" in
    awk | sql | systemd | chezmoi) ;;
    *)
      echo "::error title=check-estate-extras::unsupported check '$item' (expected awk, sql, systemd, chezmoi, or auto)"
      exit 2
      ;;
  esac
done

list_tracked() {
  local into="$1"
  shift
  collect_paths "check-estate-extras: git could not list the tracked files; its error is above. Fix that error: this action needs a readable checkout of the repository. Skipping the check is not a fix." \
    "$into" git ls-files -z -- "$@"
}

failures=0
chezmoi_work=""
trap '[[ -n "$chezmoi_work" && -d "$chezmoi_work" ]] && rm -rf -- "$chezmoi_work"' EXIT

# shellcheck source=../_shared/workflow-command.sh
source "$SHARED_DIR/workflow-command.sh"
# shellcheck source=../_shared/shell-files.sh
source "$SHARED_DIR/shell-files.sh"

record_finding() {
  local tool="$1"
  local detail="$2"
  local file="${3:-}"
  local location=""
  if [[ -n "$file" ]]; then
    location="file=$(escape_property "$file"),"
  fi
  printf '::%s %stitle=estate-extras %s::%s\n' "$level" "$location" "$(escape_property "$tool")" "$(escape_data "$detail")"
  failures=$((failures + 1))
}

run_awk() {
  local -a files=()
  list_tracked files '*.awk'
  ((${#files[@]} > 0)) || return 0
  if ! command -v gawk >/dev/null 2>&1; then
    record_finding awk "gawk is required to lint ${#files[@]} tracked .awk file(s)"
    return 0
  fi
  local file output
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(gawk --sandbox --lint=fatal --pretty-print=/dev/null -f "$file" 2>&1)"; then
      record_finding awk "${output:-gawk --lint=fatal failed}" "$file"
    fi
  done
}

run_sql() {
  local -a files=()
  list_tracked files '*.sql'
  ((${#files[@]} > 0)) || return 0
  local sqruff_bin="" install_out="" output=""
  if command -v sqruff >/dev/null 2>&1; then
    sqruff_bin="$(command -v sqruff)"
  elif [[ -z "${RUNNER_TEMP:-}" ]]; then
    record_finding sql "failed to install sqruff: RUNNER_TEMP is required"
    return 0
  else
    local release="https://github.com/quarylabs/sqruff/releases/download/v${SQRUFF_VERSION}"
    if ! install_out="$(
      URL="${release}/sqruff-linux-x86_64-musl.tar.gz" \
        SHA256="$SQRUFF_SHA256" \
        URL_ARM64="${release}/sqruff-linux-aarch64-musl.tar.gz" \
        SHA256_ARM64="$SQRUFF_SHA256_ARM64" \
        BIN=sqruff \
        ARCHIVE_MEMBER=sqruff \
        bash "$SHARED_DIR/install-release.sh" 2>&1
    )"; then
      record_finding sql "failed to install sqruff: $install_out"
      return 0
    fi
    sqruff_bin="${RUNNER_TEMP}/ci-workflows/bin/sqruff"
  fi
  if ! output="$("$sqruff_bin" lint "${files[@]}" 2>&1)"; then
    record_finding sql "${output:-sqruff lint reported findings}" "${files[0]}"
  fi
}

run_systemd() {
  local -a files=()
  list_tracked files '*.service' '*.timer'
  ((${#files[@]} > 0)) || return 0
  if ! command -v systemd-analyze >/dev/null 2>&1; then
    record_finding systemd "systemd-analyze is required to verify ${#files[@]} systemd unit file(s)"
    return 0
  fi
  local file output
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(systemd-analyze verify --man=no --recursive-errors=no "$file" 2>&1)"; then
      record_finding systemd "${output:-systemd-analyze verify failed}" "$file"
    fi
  done
}

run_chezmoi() {
  local -a files=()
  list_tracked files '*.tmpl'
  ((${#files[@]} > 0)) || return 0
  if ! command -v chezmoi >/dev/null 2>&1; then
    record_finding chezmoi "chezmoi is required to validate ${#files[@]} template file(s)"
    return 0
  fi
  local file rendered output
  chezmoi_work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/estate-extras-chezmoi.XXXXXX")"
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    rendered="$chezmoi_work/rendered"
    if ! output="$(chezmoi execute-template --init --promptDefaults <"$file" 2>&1 >"$rendered")"; then
      record_finding chezmoi "${output:-chezmoi execute-template failed}" "$file"
      continue
    fi
    case "$file" in
      *.sh.tmpl)
        if ! output="$(bash -n "$rendered" 2>&1)"; then
          record_finding chezmoi "rendered shell syntax error: $output" "$file"
        fi
        ;;
      *.json.tmpl)
        if command -v jq >/dev/null 2>&1 && ! output="$(jq empty "$rendered" 2>&1)"; then
          record_finding chezmoi "rendered JSON syntax error: $output" "$file"
        fi
        ;;
      *) ;;
    esac
  done
}

for item in "${selected[@]}"; do
  case "$item" in
    awk) run_awk ;;
    sql) run_sql ;;
    systemd) run_systemd ;;
    chezmoi) run_chezmoi ;;
    *)
      echo "::error title=check-estate-extras::unsupported check '$item'"
      exit 2
      ;;
  esac
done

if ((failures > 0)); then
  echo "check-estate-extras ($MODE): $failures finding(s)."
  [[ "$MODE" == "enforcing" ]] && exit 1
else
  echo "check-estate-extras ($MODE): passed."
fi
exit 0
