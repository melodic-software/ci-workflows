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
  git ls-files -z -- "$@"
}

failures=0
chezmoi_work=""
trap '[[ -n "$chezmoi_work" && -d "$chezmoi_work" ]] && rm -rf -- "$chezmoi_work"' EXIT

escape_data() {
  local value="$1"
  value="${value//%/%25}"
  value="${value//$'\r'/%0D}"
  value="${value//$'\n'/%0A}"
  printf '%s' "$value"
}

escape_property() {
  local value
  value="$(escape_data "$1")"
  value="${value//:/%3A}"
  value="${value//,/%2C}"
  printf '%s' "$value"
}

record_finding() {
  local tool="$1"
  local file="$2"
  local detail="$3"
  local escaped_file escaped_tool escaped_detail
  escaped_file="$(escape_property "$file")"
  escaped_tool="$(escape_property "$tool")"
  escaped_detail="$(escape_data "$detail")"
  printf '::%s file=%s,title=estate-extras %s::%s\n' "$level" "$escaped_file" "$escaped_tool" "$escaped_detail"
  failures=$((failures + 1))
}

run_awk() {
  local -a files=()
  mapfile -d '' -t files < <(list_tracked '*.awk')
  ((${#files[@]} > 0)) || return 0
  if ! command -v gawk >/dev/null 2>&1; then
    echo "::${level} title=estate-extras awk::gawk is required to lint ${#files[@]} tracked .awk file(s)"
    failures=$((failures + 1))
    return 0
  fi
  local file output
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(gawk --sandbox --lint=fatal --pretty-print=/dev/null -f "$file" 2>&1)"; then
      record_finding awk "$file" "${output:-gawk --lint=fatal failed}"
    fi
  done
}

run_sql() {
  local -a files=()
  mapfile -d '' -t files < <(list_tracked '*.sql')
  ((${#files[@]} > 0)) || return 0
  local sqruff_bin="" install_out="" output=""
  if command -v sqruff >/dev/null 2>&1; then
    sqruff_bin="$(command -v sqruff)"
  elif [[ -z "${RUNNER_TEMP:-}" ]]; then
    printf '::%s title=estate-extras sql::%s\n' "$level" "$(escape_data "failed to install sqruff: RUNNER_TEMP is required")"
    failures=$((failures + 1))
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
      printf '::%s title=estate-extras sql::%s\n' "$level" "$(escape_data "failed to install sqruff: $install_out")"
      failures=$((failures + 1))
      return 0
    fi
    sqruff_bin="${RUNNER_TEMP}/ci-workflows/bin/sqruff"
  fi
  if ! output="$("$sqruff_bin" lint "${files[@]}" 2>&1)"; then
    record_finding sql "${files[0]}" "${output:-sqruff lint reported findings}"
  fi
}

run_systemd() {
  local -a files=()
  mapfile -d '' -t files < <(list_tracked '*.service' '*.timer')
  ((${#files[@]} > 0)) || return 0
  if ! command -v systemd-analyze >/dev/null 2>&1; then
    echo "::${level} title=estate-extras systemd::systemd-analyze is required to verify ${#files[@]} systemd unit file(s)"
    failures=$((failures + 1))
    return 0
  fi
  local file output
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(systemd-analyze verify --man=no --recursive-errors=no "$file" 2>&1)"; then
      record_finding systemd "$file" "${output:-systemd-analyze verify failed}"
    fi
  done
}

run_chezmoi() {
  local -a files=()
  mapfile -d '' -t files < <(list_tracked '*.tmpl')
  ((${#files[@]} > 0)) || return 0
  if ! command -v chezmoi >/dev/null 2>&1; then
    echo "::${level} title=estate-extras chezmoi::chezmoi is required to validate ${#files[@]} template file(s)"
    failures=$((failures + 1))
    return 0
  fi
  local file rendered output
  chezmoi_work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/estate-extras-chezmoi.XXXXXX")"
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    rendered="$chezmoi_work/rendered"
    if ! output="$(chezmoi execute-template --init --promptDefaults <"$file" 2>&1 >"$rendered")"; then
      record_finding chezmoi "$file" "${output:-chezmoi execute-template failed}"
      continue
    fi
    case "$file" in
      *.sh.tmpl)
        if ! output="$(bash -n "$rendered" 2>&1)"; then
          record_finding chezmoi "$file" "rendered shell syntax error: $output"
        fi
        ;;
      *.json.tmpl)
        if command -v jq >/dev/null 2>&1 && ! output="$(jq empty "$rendered" 2>&1)"; then
          record_finding chezmoi "$file" "rendered JSON syntax error: $output"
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
