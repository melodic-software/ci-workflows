#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

CHECKS="${CHECKS:-auto}"
MODE="${MODE:-enforcing}"
ADVISORY_CHECKS="${ADVISORY_CHECKS:-}"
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
  selected=(awk systemd)
else
  read -r -a selected <<<"${CHECKS//,/ }"
fi

declare -a advisory=()
read -r -a advisory <<<"${ADVISORY_CHECKS//,/ }"
if [[ "$MODE" == "advisory" ]]; then
  advisory=(awk systemd chezmoi)
fi

for item in "${selected[@]}" "${advisory[@]}"; do
  case "$item" in
    awk | systemd | chezmoi) ;;
    *)
      echo "::error title=check-estate-extras::unsupported check '$item' (expected awk, systemd, chezmoi, or auto)"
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
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/estate-extras.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT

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

undefined_call='warning: function .(.+). called but never defined$'

print_awk_warnings_even_if_gawk_aborts() {
  LC_ALL=C gawk --sandbox --lint=invalid --pretty-print=/dev/null -f "$1" 2>&1 || true
}

note_awk_functions() {
  local program="$1" line name namespace=""
  [[ -f "$program" ]] || return 0
  while IFS= read -r line; do
    if [[ "$line" =~ ^@namespace\ \"(.+)\" ]]; then
      namespace="${BASH_REMATCH[1]}::"
    elif [[ "$line" =~ ^function\ ([[:alnum:]_:]+)\( ]]; then
      name="${BASH_REMATCH[1]}"
      [[ "$name" == *::* ]] || name="$namespace$name"
      defined["${name#awk::}"]=true
    fi
  done <"$program"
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
  local file output line name calls program="$work/program.awk"
  local -A defined=() calls_of=()
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    if ! output="$(LC_ALL=C gawk --sandbox --pretty-print="$program" -f "$file" 2>&1)"; then
      record_finding awk "${output:-gawk cannot parse $file}
Fix: correct the awk syntax at the line that gawk names. Not a fix: renaming the file, or leaving it out of this check." "$file"
      continue
    fi
    note_awk_functions "$program"
    while IFS= read -r line; do
      [[ "$line" =~ $undefined_call ]] || continue
      calls_of["$file"]+=" ${BASH_REMATCH[1]#awk::}"
    done <<<"$(print_awk_warnings_even_if_gawk_aborts "$file")"
  done
  for file in "${files[@]}"; do
    calls=""
    for name in ${calls_of["$file"]:-}; do
      [[ -n "${defined["$name"]:-}" ]] || calls+="${calls:+, }$name()"
    done
    [[ -n "$calls" ]] || continue
    record_finding awk "$file calls $calls, but no tracked .awk file that gawk can parse defines it, so the program stops when it reaches the call.
Fix: correct the name, or define the function in a tracked .awk file that the program loads. Not a fix: renaming the file, or leaving it out of this check." "$file"
  done
}

analyze_unit() {
  local status=0
  local any_unit='\.(service|socket|timer|target|mount|automount|swap|path|slice|scope|device)([^[:alnum:]]|$)'
  unit_messages="$(LC_ALL=C systemd-analyze verify --man=no --recursive-errors=no "$1" 2>&1)" || status=$?
  if ((status == 0)); then
    unit_messages=""
  elif ! grep -Eq "$any_unit" <<<"$unit_messages"; then
    record_setup_failure systemd "systemd-analyze judged no unit (exit $status), so the systemd unit files were not checked: ${unit_messages:-no message}"
    can_analyze=false
  fi
}

check_units() {
  local file output unit_name escaped_unit
  local missing_here=': (Command .+ is not executable: No such file or directory|service .+ not loaded, socket cannot be started\.)$'
  for file in "$@"; do
    [[ -f "$file" ]] || continue
    analyze_unit "$file"
    [[ "$can_analyze" == true ]] || return 0
    unit_name="${file##*/}"
    escaped_unit="$(printf '%s' "$unit_name" | sed 's/[][\.^$*+?(){}|]/\\&/g')"
    escaped_unit="${escaped_unit//@\\./@[^/[:space:]]*\\.}"
    output="$(grep -E "(^|[/[:space:]'\"\`])${escaped_unit}([:[:space:]'\"\`]|$)" <<<"$unit_messages")" || continue
    output="$(grep -Ev "$missing_here" <<<"$output")" || continue
    record_finding systemd "$output
Fix: correct the setting or section that systemd-analyze names in $file. Not a fix: removing the setting when the unit needs it, or renaming the file." "$file"
  done
}

check_drop_ins_without_their_units() {
  local file output folder unit copy stand_in="$work/stand-in"
  for file in "$@"; do
    [[ -f "$file" ]] || continue
    folder="${file%/*}"
    folder="${folder##*/}"
    unit="${folder%.d}"
    [[ "$unit" == *.* ]] || unit="any.$unit"
    copy="$stand_in/$folder/${file##*/}"
    rm -rf -- "$stand_in"
    mkdir -p -- "$stand_in/$folder"
    printf '[Unit]\nDescription=Unit for one drop-in\n' >"$stand_in/$unit"
    cp -- "$file" "$copy"
    analyze_unit "$stand_in/$unit"
    [[ "$can_analyze" == true ]] || return 0
    output="$(grep -F -- "$copy:" <<<"$unit_messages")" || continue
    record_finding systemd "${output//"$copy"/"$file"}
Fix: correct the setting or section that systemd-analyze names in $file. Not a fix: removing the setting when the unit needs it, or renaming the file." "$file"
  done
}

run_systemd() {
  local -a units=() drop_ins=()
  list_tracked units '*.service' '*.socket' '*.timer'
  list_tracked drop_ins ':(glob)**/*.service.d/*.conf' ':(glob)**/*.socket.d/*.conf' ':(glob)**/*.timer.d/*.conf' \
    ':(glob)**/service.d/*.conf' ':(glob)**/socket.d/*.conf' ':(glob)**/timer.d/*.conf'
  local count=$((${#units[@]} + ${#drop_ins[@]}))
  ((count > 0)) || return 0
  if ! command -v systemd-analyze >/dev/null 2>&1; then
    record_setup_failure systemd "systemd-analyze is missing, so $count systemd unit file(s) were not checked"
    return 0
  fi
  local unit_messages="" can_analyze=true
  check_units "${units[@]}"
  [[ "$can_analyze" == true ]] || return 0
  check_drop_ins_without_their_units "${drop_ins[@]}"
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
  for file in "${files[@]}"; do
    [[ -f "$file" ]] || continue
    rendered="$work/rendered"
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
