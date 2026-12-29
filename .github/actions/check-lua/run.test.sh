#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE CONFIG_DIR LINT_MODE STANDARDS_REF STANDARDS_DIR STANDARDS_URL
# shellcheck source=.github/scripts/with-test-git-settings.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../scripts/with-test-git-settings.sh"

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "${temporary_directory:?}"' EXIT
mapfile -t pins < <(sed -n 's/^ *\(\(STYLUA\|SELENE\)_[A-Z0-9]*\): /\1=/p' "$action_directory/action.yml")

failures=0
fail() {
  printf 'FAIL: %s\n' "$1"
  failures=$((failures + 1))
}

new_repository() {
  repository="$(mktemp -d "$temporary_directory/repository.XXXXXX")"
  git -c init.defaultBranch=main init -q "$repository"
}

write() {
  printf '%s\n' "${@:2}" >"$repository/$1"
}

remove() {
  rm -- "${repository:?}/${1:?}"
}

check() {
  git -C "$repository" add -A
  exit_code=0
  output="$(cd "$repository" && env RUNNER_OS=Linux RUNNER_ARCH=X64 RUNNER_TEMP="$runner_temp" \
    GITHUB_PATH="$temporary_directory/github-path" ASSET_CACHE_DIR="$temporary_directory/assets" \
    "${pins[@]}" "$@" bash "$action_directory/run.sh" 2>&1)" || exit_code=$?
}

expect() {
  local name="$1" expected_code="$2" text
  shift 2
  if [[ $exit_code != "$expected_code" ]]; then
    fail "$name: exit $exit_code, want $expected_code: $output"
    return
  fi
  for text in "$@"; do
    [[ $output == *"$text"* ]] || fail "$name: the output lacks '$text': $output"
  done
  printf 'checked: %s\n' "$name"
}

expect_silent_on() {
  [[ $output != *"$2"* ]] || fail "$1: the output has '$2': $output"
}

fake_tool() {
  local tool="$1" digest
  digest="$(printf '%s\n' "${pins[@]}" | sed -n "s/^${tool^^}_SHA256=//p")"
  printf '%s' "$digest" >"$runner_temp/ci-workflows/bin/.$tool.sha256"
  printf '#!/usr/bin/env bash\n[[ $1 != --version ]] || exit 0\n%s\n' "$2" >"$runner_temp/ci-workflows/bin/$tool"
  chmod +x "$runner_temp/ci-workflows/bin/$tool"
}

finish() {
  if ((failures > 0)); then
    printf '%d failure(s)\n' "$failures"
    exit 1
  fi
  echo "check-lua: $1"
  exit 0
}

runner_temp="$temporary_directory/fake-runner"
mkdir -p -- "$runner_temp/ci-workflows/bin" "$temporary_directory/config" "$temporary_directory/empty-config"
touch "$temporary_directory/config/"{stylua,selene}.toml
fake_config=(CONFIG_DIR="$temporary_directory/config")
no_findings='printf "Results:\n0 errors\n0 warnings\n0 parse errors\n"'

new_repository
check
expect 'a repository without Lua passes' 0 'no tracked *.lua file'
check RUNNER_ARCH=ARM64
expect 'an ARM64 runner is refused' 2 'this runner is Linux/ARM64, and this action installs only the Linux X64 builds' 'Fix: run the job on a Linux X64 runner'
check LINT_MODE=strict
expect 'an unknown lint mode is refused' 2 "lint-mode is 'strict'. Fix: pass enforcing or advisory"

write bare.lua 'x   = 1'
write valued.lua 'x   = 1'
write generated.lua 'x   = 1'
write .gitattributes 'bare.lua linguist-vendored' 'valued.lua linguist-vendored=true' 'generated.lua linguist-generated=true'
check
expect 'vendored and generated files are left out' 0 'no tracked *.lua file'

new_repository
write clean.lua 'print(1)'
fake_tool stylua ''
fake_tool selene "$no_findings"
check "${fake_config[@]}"
expect 'tools that report nothing pass' 0 '1 files pass'
for mode in enforcing advisory; do
  for broken in 'exit 0' 'echo stopped; exit 1' "$no_findings; exit 1" "$no_findings; exit 101" \
    'printf "Results:\n1 errors\n0 warnings\n0 parse errors\n"' \
    'printf "Results:\n1 errors\n0 warnings\n1 parse error\n"; exit 1' \
    "$no_findings; echo 'ERROR: lua version lua54 in standard library' >&2"; do
    fake_tool selene "$broken"
    check "${fake_config[@]}" LINT_MODE="$mode"
    expect "$mode: selene that runs '$broken' has not checked anything" 2 'selene failed (exit' 'Fix: ' 'Not a fix: '
  done
done
fake_tool selene "$no_findings"
for broken in 'exit 1' 'exit 101' 'echo "thread panicked" >&2; exit 101' \
  "echo '{\"message\":\"no such option\",\"type\":\"error\"}' >&2"; do
  fake_tool stylua "$broken"
  check "${fake_config[@]}"
  expect "StyLua that runs '$broken' has not checked anything" 2 'StyLua failed (exit' 'Fix: ' 'Not a fix: '
done
fake_tool stylua "echo '{\"file\":\"a%b:c,d\\r\\ne.lua\",\"mismatches\":[{\"original_start_line\":0}]}'; exit 1"
check "${fake_config[@]}"
expect 'a file name is escaped in its annotation' 1 \
  '::error file=a%25b%3Ac%2Cd%0D%0Ae.lua,line=1,col=1,title=StyLua::a%25b:c,d%0D%0Ae.lua:1:1: StyLua: not formatted'
write annotations.jq 'def unformatted: "from the checkout"; def stylua_syntax_error: empty; def stylua_cause: empty; def selene_finding($level): "from the checkout";'
write workflow-command.jq 'def data: "from the checkout"; def property: "from the checkout";'
fake_tool stylua "echo '{\"file\":\"clean.lua\",\"mismatches\":[{\"original_start_line\":0}]}'; exit 1"
fake_tool selene 'echo "{\"code\":\"undefined_variable\",\"message\":\"unknown\",\"primary_label\":{\"filename\":\"clean.lua\",\"span\":{\"start_line\":0,\"start_column\":0}}}"
printf "Results:\n1 errors\n0 warnings\n0 parse errors\n"; exit 1'
check "${fake_config[@]}"
expect 'jq modules in the checkout are ignored' 1 'clean.lua:1:1: StyLua: not formatted' \
  'clean.lua:1:1: selene undefined_variable: unknown'
expect_silent_on 'jq modules in the checkout are ignored' 'from the checkout'
fake_tool stylua "echo '{\"type\":\"parse_error\",\"filename\":\"clean.lua\",\"message\":\"unexpected token\",\"location\":{\"start_line\":1,\"start_column\":1}}' >&2; exit 1"
fake_tool selene "$no_findings"
check "${fake_config[@]}"
expect 'a StyLua parse error is named with jq modules in the checkout' 2 'clean.lua:1:1: StyLua parse_error: unexpected token'
remove annotations.jq
remove workflow-command.jq
check CONFIG_DIR="$temporary_directory/empty-config"
expect 'a config folder without stylua.toml is refused' 2 'empty-config has no stylua.toml. Fix: correct config-dir'

for replaced in selene-std.toml {standards-lua,lua51}.{toml,yml,yaml}; do
  write "$replaced" 'globals: {}'
  check
  expect "a root $replaced is refused" 2 "::$replaced in the repository root" \
    "Fix: move its globals into selene-std.yaml with base: standards-lua, then delete $replaced." 'Not a fix: '
  remove "$replaced"
done

fake_tool stylua ''
for globals_file in selene-std.yaml selene-std.yml; do
  for content in 'base: lua51' 'globals: {}' '  base: standards-lua' 'base: standards-lua-old'; do
    write "$globals_file" "$content"
    check "${fake_config[@]}"
    expect "$globals_file with only '$content' is refused" 2 \
      "::$globals_file has no line base: standards-lua" 'Fix: make that its top-level base.' 'Not a fix: '
  done
  for content in 'base: standards-lua' "base: 'standards-lua' # shared"; do
    write "$globals_file" "$content"
    check "${fake_config[@]}"
    expect "$globals_file with '$content' is accepted" 0 '1 files pass'
  done
  remove "$globals_file"
done

machine="$(uname -m)"
[[ $machine == x86_64 ]] ||
  finish "the cases without the real tools passed; the Test Lua job runs the others, because selene has no $machine build"

runner_temp="$temporary_directory/runner"
mkdir -p -- "$runner_temp"

new_repository
cp -- "$action_directory/fixtures/clean.lua" "$repository/clean.lua"
check
expect 'a clean file passes' 0 '1 files pass StyLua'
standards="$(printf '%s\n' "$runner_temp"/ci-workflows-standards/*/.git)"
standards="${standards%/.git}"

write '-two passes.lua' 'local function voyage(input)' \
  '  local names, nodes = {}, { { world = input.player, zone = input.zone, cost = 0 }, { world = input.target, zone = input.targetZone, target = true } }' \
  '  return names, nodes' 'end' 'print(voyage)'
write named.lua 'local name   = 1' 'print(name)'
write .gitattributes 'named.lua linguist-generated=false -linguist-vendored'
for mode in enforcing advisory; do
  check LINT_MODE="$mode"
  expect "$mode: unformatted files fail" 1 'file=-two passes.lua,line=2,' '-two passes.lua:2:1: StyLua: not formatted' \
    'named.lua:1:1: StyLua: not formatted' 'would rewrite 2 of 3 files' \
    'repeat the last one until it passes with --check added' 'Not a fix: '
done
follow_format_fix() {
  local format_fix="${output#*--check added:%0A}"
  format_fix="${format_fix%%%0ANot a fix: *}"
  format_fix="${format_fix//%0A/$'\n'}"
  (cd "$repository" && PATH="$runner_temp/ci-workflows/bin:$PATH" TMPDIR="$temporary_directory" \
    GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0="url.file://$standards.insteadOf" \
    GIT_CONFIG_VALUE_0=https://github.com/melodic-software/standards.git \
    GIT_CONFIG_KEY_1=advice.detachedHead GIT_CONFIG_VALUE_1=false \
    bash -euc "$format_fix")
}
follow_format_fix
check
expect 'one StyLua run can leave a file unsettled' 1 'would rewrite 1 of 3 files'
follow_format_fix
check
expect 'the printed format fix, repeated, passes' 0 '3 files pass'

check_out_again() {
  git -C "$repository" -c core.safecrlf=false add -A
  remove "$1"
  git -C "$repository" checkout-index "$1"
}
new_repository
write windows.lua 'print(1)'
write .gitattributes '*.lua text eol=crlf'
check_out_again windows.lua
check
expect 'files checked out with CRLF fail' 1 'windows.lua:1:1: StyLua: not formatted' \
  'Fix: set eol=lf for the Lua files in .gitattributes, which has eol=crlf. Then run these commands'
write .gitattributes '*.lua text eol=lf'
follow_format_fix
check_out_again windows.lua
check
expect 'the printed fix for CRLF files passes' 0 '1 files pass'

new_repository
write shout.LUA 'print(Missing)'
check
expect 'an upper-case extension is checked' 1 'shout.LUA:1:7: selene undefined_variable'

new_repository
write host.lua 'print(HostName)' 'print(HostLabel)'
check
expect 'undefined variables fail' 1 '::error file=host.lua,line=1,col=7,title=selene undefined_variable::' \
  'host.lua:2:7: selene undefined_variable: `HostLabel` is not defined' 'reports 2 findings' \
  'in selene-std.yaml with base: standards-lua' 'Not a fix: any: true'
expect_silent_on 'undefined variables' 'files pass'
check LINT_MODE=advisory
expect 'advisory mode only warns' 0 '::warning file=host.lua,line=1,' 'reports 2 findings' 'lint-mode is advisory' \
  '1 files pass StyLua'
expect_silent_on 'advisory mode only warns' 'and selene'
expect_silent_on 'advisory mode only warns' '::error'
host_name=('base: standards-lua' 'globals:' '  HostName:' '    property: read-only')
for globals_file in selene-std.yaml selene-std.yml; do
  write "$globals_file" "${host_name[@]}"
  check
  expect "a global declared in $globals_file is known, any other name is not" 1 'reports 1 findings' "in $globals_file with base"
  expect_silent_on "$globals_file" '`HostName`'
  remove "$globals_file"
done
write host.lua 'print(HostName)'
write selene-std.yaml "${host_name[@]}"
check
expect 'the printed fix for an undefined variable passes' 0 '1 files pass'

write other.lua 'print(Other)'
write lua51.yml 'globals:' '  Other:' '    property: read-only'
check
expect 'a root lua51.yml is refused beside a globals file' 2 'Fix: move its globals into selene-std.yaml'
remove lua51.yml
write selene-std.yaml "${host_name[@]}" '  Other:' '    property: read-only'
write selene-std.yml "${host_name[@]}" '  Label:' '    property: read-only'
write label.lua 'print(Label)'
check
expect 'two globals files are refused' 2 'selene reads only selene-std.yml' \
  'Fix: move the globals of both into selene-std.yaml with base: standards-lua, then delete selene-std.yml.' 'Not a fix: '
remove selene-std.yml
write selene-std.yaml "${host_name[@]}" '  Other:' '    property: read-only' '  Label:' '    property: read-only'
check
expect 'the printed fix for two globals files passes' 0 '3 files pass'
remove label.lua

write selene-std.toml '[selene]' 'base = "lua51"' '[HostName]' 'property = "read-only"' '[Other]' 'property = "read-only"'
remove selene-std.yaml
check
expect 'a root selene-std.toml is refused' 2 'Fix: move its globals into selene-std.yaml with base: standards-lua, then delete selene-std.toml.'
remove selene-std.toml
write selene-std.yaml "${host_name[@]}" '  Other:' '    property: read-only'
write lua51.lua 'return {}'
check
expect 'the printed fix for a replaced file passes, and lua51.lua is an ordinary file' 0 '3 files pass'

for mode in enforcing advisory; do
  write selene-std.yaml "${host_name[@]}" '  Other:' '    property: read-only' 'lua_versions: [lua54]'
  check LINT_MODE="$mode"
  expect "$mode: another Lua version is a tool failure" 2 'selene failed (exit' \
    'lua version lua54 in standard library' 'no lua_versions'
  write selene-std.yaml 'base: standards-lua' 'globals: ['
  check LINT_MODE="$mode"
  expect "$mode: an unreadable globals file is a tool failure" 2 'selene failed (exit 1)' 'selene-std.yaml' \
    'needs base: standards-lua'
done
write selene-std.yaml "${host_name[@]}" '  Other:' '    property: read-only'
check
expect 'the printed fix for a globals file passes' 0 '3 files pass'

new_repository
write jump.lua 'goto done' '::done::'
for mode in enforcing advisory; do
  check LINT_MODE="$mode"
  expect "$mode: StyLua and selene both reject goto" 2 'jump.lua:1:6: StyLua parse_error: ' \
    'jump.lua:1:6: selene parse_error: ' 'StyLua cannot parse the files' 'selene cannot parse the files' \
    'write goto, //, bitwise operators and <const> in 5.1 forms'
  expect_silent_on "$mode: goto" ' failed (exit'
done
write missing.lua 'print(Missing)'
check
expect 'a finding does not hide a syntax error' 2 'missing.lua:1:7: selene undefined_variable' 'reports 1 findings'
remove missing.lua
write jump.lua 'print("done")'
check
expect 'the printed fix for a syntax error passes' 0 '1 files pass'
printf '\357\273\277print(1)\n' >"$repository/marked.lua"
check
expect 'a byte order mark is explained' 2 'marked.lua:1:1: StyLua parse_error: unexpected character' \
  'invisible byte order mark: save the file as UTF-8 without one'
write marked.lua 'print(1)'
check
expect 'the printed fix for a byte order mark passes' 0 '2 files pass'
remove marked.lua

readme="$standards/components/lua/README.md"
accessor="$(sed -n '/^```lua$/,/^```$/{/^```/d;p;}' "$readme")"
write accessor.lua "$(sed '/^ *--/d' <<<"$accessor")" 'print(host_global("Frame1"))'
read_line="$(sed -n '/_G/=' "$repository/accessor.lua")"
check
expect 'reading _G fails' 1 "accessor.lua:$read_line:10: selene global_usage" 'use the one accessor shown under Lint choices' \
  'any other selene: allow comment'
write accessor.lua "$accessor" 'print(host_global("Frame1"))'
check
expect 'the accessor that the message points to passes' 0 '2 files pass'
remove accessor.lua

printf '\377\376' >"$repository/binary.lua"
check LINT_MODE=advisory
expect 'a file that is not UTF-8 is a tool failure' 2 'StyLua failed' 'failed to read binary.lua'
write binary.lua 'print("readable")'
ln -s absent "$repository/link.lua"
check LINT_MODE=advisory
expect 'a file that selene cannot open is not a finding' 2 'selene failed' 'Error getting metadata of link.lua'
remove link.lua
check
expect 'the printed fix for unreadable files passes' 0 '2 files pass'

new_repository
write layout.lua "local name   = 'x'" 'print(name)'
write host.lua 'print(HostName)'
write stylua.toml 'quote_style = "ForceSingle"'
write .styluaignore 'layout.lua'
write .editorconfig '[*]' 'quote_type = single'
write selene.toml 'std = "lua51"' 'exclude = ["*.lua"]' '[lints]' 'undefined_variable = "allow"'
check
expect 'local StyLua and selene settings have no effect' 1 'layout.lua:1:1: StyLua: not formatted' \
  'host.lua:1:7: selene undefined_variable'

check SELENE_SHA256="$(printf '0%.0s' {1..64})"
expect 'a wrong checksum stops the check' 2 'selene could not be installed' 'Fix: ' 'Not a fix: '

finish 'all cases passed'
