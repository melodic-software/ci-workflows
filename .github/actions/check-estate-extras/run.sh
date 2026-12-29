#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

CHECKS="${CHECKS:-auto}"
MODE="${MODE:-enforcing}"
ADVISORY_CHECKS="${ADVISORY_CHECKS:-}"
SQRUFF_VERSION="${SQRUFF_VERSION:-}"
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

declare -a selected=()
if [[ "$CHECKS" == "auto" ]]; then
  selected=(awk sql systemd)
else
  read -r -a selected <<<"${CHECKS//,/ }"
fi

declare -a advisory=()
read -r -a advisory <<<"${ADVISORY_CHECKS//,/ }"
if [[ "$MODE" == "advisory" ]]; then
  advisory=(awk sql systemd chezmoi)
fi

for item in "${selected[@]}" "${advisory[@]}"; do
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

findings=0
blocking_findings=0
has_judged_blocking_checks=true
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
  local level="error"
  if [[ " ${advisory[*]} " == *" $tool "* ]]; then
    level="warning"
  else
    blocking_findings=$((blocking_findings + 1))
  fi
  if [[ -n "$file" ]]; then
    location="file=$(escape_property "$file"),"
  fi
  printf '::%s %stitle=estate-extras %s::%s\n' "$level" "$location" "$(escape_property "$tool")" "$(escape_data "$detail")"
  findings=$((findings + 1))
}

record_setup_failure() {
  local tool="$1"
  local cause="$2"
  local blocking_before="$blocking_findings"
  record_finding "$tool" "$cause. Fix: re-run the job after a failed download; otherwise correct that cause on the runner. Not a fix: removing or renaming the files, or this check."
  if ((blocking_findings > blocking_before)); then
    has_judged_blocking_checks=false
  fi
}

install_missing_gawk() {
  if command -v gawk >/dev/null 2>&1 || ! command -v apt-get >/dev/null 2>&1; then
    return 0
  fi
  local -a apt=(sudo -n timeout -k 2 120 apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq)
  local -a install=("${apt[@]}" install -y --no-install-recommends gawk)
  "${install[@]}" >&2 || { "${apt[@]}" update >&2 && "${install[@]}" >&2; } || true
}

run_awk() {
  local -a files=()
  list_tracked files '*.awk'
  ((${#files[@]} > 0)) || return 0
  install_missing_gawk
  if ! command -v gawk >/dev/null 2>&1; then
    record_setup_failure awk "gawk is missing and could not be installed, so ${#files[@]} tracked .awk file(s) were not checked"
    return 0
  fi
  local file output
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(LC_ALL=C gawk --sandbox --pretty-print=/dev/null -f "$file" 2>&1)"; then
      record_finding awk "${output:-gawk cannot parse $file}
Fix: correct the awk syntax at the line that gawk names. Not a fix: renaming the file, or leaving it out of this check." "$file"
    fi
  done
}

run_sql() {
  local -a files=()
  list_tracked files '*.sql'
  ((${#files[@]} > 0)) || return 0
  local sqruff_bin="" install_out="" file="" output=""
  if command -v sqruff >/dev/null 2>&1; then
    sqruff_bin="$(command -v sqruff)"
  elif [[ -z "${RUNNER_TEMP:-}" || -z "$SQRUFF_VERSION" ]]; then
    record_setup_failure sql "failed to install sqruff: RUNNER_TEMP and SQRUFF_VERSION are required"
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
      record_setup_failure sql "failed to install sqruff: $install_out"
      return 0
    fi
    sqruff_bin="${RUNNER_TEMP}/ci-workflows/bin/sqruff"
  fi
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$("$sqruff_bin" --nocolor lint --format human "$file" 2>&1)"; then
      record_finding sql "${output:-sqruff rejects $file}
Fix: run sqruff fix ${file@Q} and correct by hand what it leaves. If the file is not in the ANSI dialect, first set it in a .sqruff file at the repository root: [sqruff], then dialect = <name>. Not a fix: a noqa comment, or switching a rule off." "$file"
    fi
  done
}

run_systemd() {
  local -a files=()
  list_tracked files '*.service' '*.socket' '*.timer'
  ((${#files[@]} > 0)) || return 0
  if ! command -v systemd-analyze >/dev/null 2>&1; then
    record_setup_failure systemd "systemd-analyze is missing, so ${#files[@]} systemd unit file(s) were not checked"
    return 0
  fi
  local file output unit_name escaped_unit
  local missing_here=': (Command .+ is not executable: No such file or directory|service .+ not loaded, socket cannot be started\.)$'
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    output="$(LC_ALL=C systemd-analyze verify --man=no --recursive-errors=no "$file" 2>&1)" && continue
    if [[ -z "$output" ]]; then
      output="systemd-analyze rejects $file"
    else
      unit_name="${file##*/}"
      escaped_unit="$(printf '%s' "$unit_name" | sed 's/[][\.^$*+?(){}|]/\\&/g')"
      escaped_unit="${escaped_unit//@\\./@[^/[:space:]]*\\.}"
      output="$(grep -E "(^|[/[:space:]'\"\`])${escaped_unit}([:[:space:]'\"\`]|$)" <<<"$output")" || continue
      output="$(grep -Ev "$missing_here" <<<"$output")" || continue
    fi
    record_finding systemd "$output
Fix: correct the setting or section that systemd-analyze names in $file. Not a fix: removing the setting when the unit needs it, or renaming the file." "$file"
  done
}

run_chezmoi() {
  local -a files=()
  list_tracked files '*.tmpl'
  ((${#files[@]} > 0)) || return 0
  if ! command -v chezmoi >/dev/null 2>&1; then
    record_setup_failure chezmoi "chezmoi is missing, so ${#files[@]} template file(s) were not checked"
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

if [[ "$has_judged_blocking_checks" == true ]]; then
  echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
fi
if ((findings > 0)); then
  echo "check-estate-extras: $findings finding(s), $blocking_findings of them blocking."
else
  echo "check-estate-extras: passed."
fi
((blocking_findings == 0))
