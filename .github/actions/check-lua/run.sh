#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly here
readonly FINDINGS=1 NOT_CHECKED=2
: "${STYLUA_VERSION:?}" "${STYLUA_SHA256:?}" "${SELENE_VERSION:?}" "${SELENE_SHA256:?}"
readonly NOT_A_FIX="Not a fix: marking a file you maintain linguist-vendored or linguist-generated, or removing this check"
result=0
line_ending_fix=''
passed="StyLua $STYLUA_VERSION and selene $SELENE_VERSION"

# shellcheck source=../_shared/workflow-command.sh
source "$here/../_shared/workflow-command.sh"

error() {
  printf '::error title=check-lua::%s\n' "$(escape_data "$1")"
}

record() {
  ((result >= $1)) || result="$1"
}

stop() {
  error "$1"
  exit "$NOT_CHECKED"
}

annotate() {
  jq -r -f "$here/annotations.jq" --arg report "$1" --arg level "${2:-}"
}

list_lua_files() {
  local attributes="$work/attributes" path attribute value
  local -A left_out=() checked_out_as_crlf=()
  local -a tracked=()
  git ls-files -z -- ':(icase)*.lua' >"$work/tracked"
  git check-attr -z --stdin linguist-vendored linguist-generated eol <"$work/tracked" >"$attributes"
  while IFS= read -r -d '' path && IFS= read -r -d '' attribute && IFS= read -r -d '' value; do
    if [[ $attribute == eol ]]; then
      [[ $value != crlf ]] || checked_out_as_crlf["$path"]=1
    elif [[ $value == set || $value == true ]]; then
      left_out["$path"]=1
    fi
  done <"$attributes"
  mapfile -d '' -t tracked <"$work/tracked"
  for path in "${tracked[@]}"; do
    [[ -z ${left_out["$path"]:-} ]] || continue
    files+=("$path")
    [[ -z ${checked_out_as_crlf["$path"]:-} ]] ||
      line_ending_fix='set eol=lf for the Lua files in .gitattributes, which has eol=crlf. Then '
  done
}

check_globals_files() {
  local name
  for name in selene-std.toml {standards-lua,lua51}.{toml,yml,yaml}; do
    [[ -e $name ]] || continue
    stop "$name in the repository root: selene reads it instead of the shared file, so the shared globals can be lost. Fix: move its globals into $globals_file with base: standards-lua, then delete $name. Not a fix: renaming it to another extension."
  done
  [[ -e $globals_file ]] || return 0
  [[ $globals_file == selene-std.yaml || ! -e selene-std.yaml ]] ||
    stop "$globals_file and selene-std.yaml in the repository root: selene reads only $globals_file. Fix: move the globals of both into selene-std.yaml with base: standards-lua, then delete $globals_file. Not a fix: deleting one without moving its globals."
  grep -Eq "^base:[[:space:]]+[\"']?standards-lua[\"']?[[:space:]]*(#.*)?$" "$globals_file" ||
    stop "$globals_file has no line base: standards-lua, so the shared globals are lost. Fix: make that its top-level base. Not a fix: copying the shared globals into it."
}

resolve_config() {
  local file
  if [[ -z $config_dir ]]; then
    config_dir="$(bash "$here/../download-standards/checkout.sh")/components/lua" || exit "$NOT_CHECKED"
    fetch_config=$'standards="$(mktemp -d)"\ngit clone --quiet --depth 1 https://github.com/melodic-software/standards.git "$standards"\n'
    shown_config='"$standards/components/lua/stylua.toml"'
  else
    fetch_config=''
    printf -v shown_config '%q' "$config_dir/stylua.toml"
  fi
  for file in stylua.toml selene.toml; do
    [[ -f $config_dir/$file ]] ||
      stop "$config_dir has no $file. Fix: correct config-dir where the action is called, or restore components/lua/$file in melodic-software/standards. Not a fix: an empty $file."
  done
}

install_tool() {
  URL="$2" SHA256="$3" BIN="$1" ARCHIVE_MEMBER="$1" bash "$here/../_shared/install-release.sh" ||
    stop "$1 could not be installed; the cause is above. Fix: re-run the job if the download failed. If the checksum differs, correct the pin in .github/actions/check-lua/action.yml of ci-workflows. Not a fix: accepting the new checksum without knowing why the file changed."
}

install_tools() {
  install_tool stylua "https://github.com/JohnnyMorganz/StyLua/releases/download/v$STYLUA_VERSION/stylua-linux-x86_64.zip" "$STYLUA_SHA256"
  install_tool selene "https://github.com/Kampfkarren/selene/releases/download/$SELENE_VERSION/selene-light-$SELENE_VERSION-linux.zip" "$SELENE_SHA256"
  # shellcheck source=../_shared/prepend-ci-bin.sh
  source "$here/../_shared/prepend-ci-bin.sh"
}

run_tool() {
  status=0
  "$@" >"$work/out" 2>"$work/err" || status=$?
}

report_syntax_errors() {
  record "$NOT_CHECKED"
  error "$1 cannot parse the files named above. Fix: correct the syntax there. Only Lua 5.1 parses, so write goto, //, bitwise operators and <const> in 5.1 forms. An unexpected character at 1:1 can be an invisible byte order mark: save the file as UTF-8 without one. Not a fix: lua_versions in $globals_file, because the released selene has no parser for another version. $NOT_A_FIX."
}

report_tool_failure() {
  record "$NOT_CHECKED"
  error "$1 failed (exit $status), so the Lua files are not checked${2:+: $2}. Fix: correct the cause named here. A globals file in the repository root needs base: standards-lua and no lua_versions, and every Lua file must be readable UTF-8. If no cause is named, re-run the job. $NOT_A_FIX."
}

check_format() {
  local command cause syntax_errors
  local -a unformatted=()
  run_tool stylua --check --output-format=Json --config-path "$config_dir/stylua.toml" -- "${files[@]}"
  if ! jq empty "$work/err" 2>/dev/null; then
    report_tool_failure StyLua "$(<"$work/err")"
    return
  fi
  annotate unformatted <"$work/out"
  jq -j '.file + "\u0000"' "$work/out" >"$work/unformatted"
  mapfile -d '' -t unformatted <"$work/unformatted"
  if ((${#unformatted[@]} > 0)); then
    record "$FINDINGS"
    printf -v command ' %q' "${unformatted[@]}"
    error "StyLua $STYLUA_VERSION would rewrite ${#unformatted[@]} of ${#files[@]} files, named above. Fix: ${line_ending_fix}run these commands in the repository root. One run does not always settle, so repeat the last one until it passes with --check added:
${fetch_config}stylua --config-path $shown_config --$command
Not a fix: a stylua: ignore comment, or a local stylua.toml or .editorconfig, which this check does not read. $NOT_A_FIX."
  fi
  cause="$(annotate stylua_cause <"$work/err")"
  syntax_errors="$(annotate stylua_syntax_error <"$work/err")"
  if [[ -n $syntax_errors ]]; then
    printf '%s\n' "$syntax_errors"
    report_syntax_errors StyLua
  fi
  if [[ -n $cause ]] || { [[ -z $syntax_errors ]] && ((status != (${#unformatted[@]} > 0 ? 1 : 0))); }; then
    report_tool_failure StyLua "$cause"
  fi
}

count() {
  sed -n "s/^\([0-9][0-9]*\) $1\$/\1/p" "$work/out"
}

check_lint() {
  local level=error errors warnings parse_errors total
  [[ $LINT_MODE == enforcing ]] || level=warning
  run_tool selene --color=never --display-style=Json --config "$config_dir/selene.toml" -- "${files[@]}"
  sed -n '/^{/p' "$work/out" | annotate selene_finding "$level"
  errors="$(count errors)" warnings="$(count warnings)" parse_errors="$(count 'parse errors')"
  total=$((errors + warnings + parse_errors))
  if [[ -s $work/err || -z $errors || -z $warnings || -z $parse_errors ]] || ! grep -qx 'Results:' "$work/out" || ((status != (total > 0 ? 1 : 0))); then
    report_tool_failure selene "$(<"$work/err")"
    return
  fi
  ((parse_errors == 0)) || report_syntax_errors selene
  ((errors + warnings > 0)) || return 0
  if [[ $LINT_MODE == advisory ]]; then
    echo "check-lua: selene $SELENE_VERSION reports $((errors + warnings)) findings, named above. They do not fail this run because lint-mode is advisory."
    passed="StyLua $STYLUA_VERSION"
    return
  fi
  record "$FINDINGS"
  error "selene $SELENE_VERSION reports $((errors + warnings)) findings, named above with their rule. Fix: correct the code there; https://kampfkarren.github.io/selene/lints/<rule>.html explains each rule. For undefined_variable, correct the spelling, or declare a global that the host provides, with its real shape, in $globals_file with base: standards-lua. For global_usage, declare the global and read it by its name. Only for a name known at run time, use the one accessor shown under Lint choices in https://github.com/melodic-software/standards/blob/main/components/lua/README.md. Not a fix: any: true, reading a fixed name through _G or getfenv, any other selene: allow comment, or lint-mode advisory. $NOT_A_FIX."
}

LINT_MODE="${LINT_MODE:-enforcing}"
[[ $LINT_MODE == enforcing || $LINT_MODE == advisory ]] ||
  stop "lint-mode is '$LINT_MODE'. Fix: pass enforcing or advisory where the action is called."
[[ ${RUNNER_OS:-}/${RUNNER_ARCH:-} == Linux/X64 ]] ||
  stop "this runner is ${RUNNER_OS:-unknown}/${RUNNER_ARCH:-unknown}, and this action installs only the Linux X64 builds of StyLua and selene. Fix: run the job on a Linux X64 runner, such as ubuntu-24.04. Not a fix: skipping the check on this runner."

config_dir="${CONFIG_DIR:-}"
globals_file=selene-std.yaml
[[ ! -e selene-std.yml ]] || globals_file=selene-std.yml
work="$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is not set}/check-lua.XXXXXX")"
trap 'rm -rf -- "${work:?}"' EXIT

files=()
list_lua_files
if ((${#files[@]} == 0)); then
  echo "check-lua: no tracked *.lua file to check; vendored and generated files are left out."
  exit 0
fi
check_globals_files
resolve_config
install_tools
check_format
check_lint
((result > 0)) || echo "check-lua: ${#files[@]} files pass $passed."
exit "$result"
