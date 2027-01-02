#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
run_sh="$here/run.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

make_stub() {
  local bin_dir="$1" name="$2" body="$3"
  mkdir -p "$bin_dir"
  printf '#!/usr/bin/env bash\n%s\n' "$body" >"$bin_dir/$name"
  chmod +x "$bin_dir/$name"
}

repo1="$tmp/empty"
git init -q "$repo1"
out="$(cd "$repo1" && CHECKS=auto MODE=enforcing bash "$run_sh")"
[[ "$out" == *"passed"* ]]

repo2="$tmp/awk"
git init -q "$repo2"
cat >"$repo2/good.awk" <<'EOF'
BEGIN { denominator = 1 }
END { print 1 / denominator }
EOF
side_effect="$tmp/awk-rce-marker"
printf 'END { system("touch %s") }\n' "$side_effect" >"$repo2/no-exec.awk"
git -C "$repo2" add good.awk no-exec.awk
if command -v gawk >/dev/null 2>&1; then
  (cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null 2>&1) || true
  if [[ -e "$side_effect" ]]; then
    echo "gawk executed END { system(...) } instead of parse-only checking" >&2
    exit 1
  fi
  git -C "$repo2" rm -f -q no-exec.awk
  printf 'function pad(n) { return defined_elsewhere(n) }\nBEGIN { n = 1; print pad(n) }\n' >"$repo2/library.awk"
  git -C "$repo2" add library.awk
  undefined_status=0
  undefined_out="$(cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh")" || undefined_status=$?
  [[ "$undefined_status" == 1 ]]
  [[ "$undefined_out" == "::error file=library.awk,title=estate-extras awk::library.awk calls defined_elsewhere(), but no tracked .awk file "*"%0AFix: "*"Not a fix: "* ]]
  printf 'function defined_elsewhere(n) { return n + 1 }\n' >"$repo2/elsewhere.awk"
  git -C "$repo2" add elsewhere.awk
  (cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)
  printf '@namespace "text"\nfunction pad(n) { return n }\n' >"$repo2/elsewhere.awk"
  printf 'BEGIN { print 1 + text::pad(2) }\n' >"$repo2/library.awk"
  (cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)
  git -C "$repo2" rm -f -q library.awk elsewhere.awk
  printf 'BEGIN { print length(; }\n' >"$repo2/planted.awk"
  git -C "$repo2" add planted.awk
  : >"$tmp/output"
  planted_status=0
  planted_out="$(cd "$repo2" && GITHUB_OUTPUT="$tmp/output" CHECKS=awk MODE=enforcing bash "$run_sh")" || planted_status=$?
  [[ "$planted_status" == 1 && "$(<"$tmp/output")" == judged=true ]]
  [[ "$planted_out" == "::error file=planted.awk,title=estate-extras awk::gawk: planted.awk:1:"*"%0AFix: correct the awk syntax"*"Not a fix: "* ]]
  printf 'BEGIN { print length("") }\n' >"$repo2/planted.awk"
  (cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)
  git -C "$repo2" rm -f -q planted.awk
fi
bins="$tmp/bins"
make_stub "$bins" gawk "$(
  cat <<'STUB'
for a in "$@"; do
  if [[ "$a" == *bad.awk ]]; then printf 'line1\n::error::injected\n' >&2; exit 1; fi
done
exit 0
STUB
)"
(cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)

printf 'BEGIN { broken(\n' >"$repo2/bad.awk"
git -C "$repo2" add bad.awk
if (cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null 2>&1); then
  echo "expected bad.awk to fail enforcing mode" >&2
  exit 1
fi
advisory_out="$(cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=advisory bash "$run_sh")"
[[ "$advisory_out" == *"::warning file=bad.awk,title=estate-extras awk::line1%0A::error::injected"* ]]

repo3="$tmp/extras"
git init -q "$repo3"
printf '[Unit]\nDescription=Test\n' >"$repo3/demo.service"
printf 'if then fi\n' >"$repo3/broken.sh.tmpl"
git -C "$repo3" add demo.service broken.sh.tmpl

make_stub "$bins" systemd-analyze 'exit 0'
make_stub "$bins" chezmoi 'cat'

(cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS=auto MODE=enforcing bash "$run_sh" >/dev/null)

if (cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS=chezmoi MODE=enforcing bash "$run_sh" >/dev/null 2>&1); then
  echo "expected explicit chezmoi opt-in to catch broken.sh.tmpl" >&2
  exit 1
fi

printf 'echo "ok"\n' >"$repo3/broken.sh.tmpl"
git -C "$repo3" add broken.sh.tmpl
(cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS="systemd,chezmoi" MODE=enforcing bash "$run_sh" >/dev/null)

make_stub "$bins" systemd-analyze 'printf "%s:3: Unknown key\n" "${@: -1}"; exit 1'
printf '[Unit]\nDescription=Second\n' >"$repo3/second.service"
git -C "$repo3" add second.service
advisory_out="$(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd ADVISORY_CHECKS=systemd MODE=enforcing bash "$run_sh")"
for file in demo.service second.service; do
  [[ "$advisory_out" == *"::warning file=$file,title=estate-extras systemd::$file:3: Unknown key%0AFix: "* ]]
done
if (cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh" >/dev/null); then
  echo "expected a systemd finding to fail without advisory-checks" >&2
  exit 1
fi
git -C "$repo3" rm -f -q second.service

removed_status=0
removed_out="$(cd "$repo3" && CHECKS=sql MODE=enforcing bash "$run_sh")" || removed_status=$?
[[ "$removed_status" == 2 && "$removed_out" == *"unsupported check 'sql'"* ]]

make_stub "$bins" systemd-analyze 'echo "demo.service: Command /opt/demo is not executable: No such file or directory"; exit 1'
(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh" >/dev/null)
make_stub "$bins" systemd-analyze 'printf "%s\n" "/usr/lib/systemd/system/apt-daily.service:12: Unknown key" "other-demo.service:4: Unknown key" "demo.service: Command /opt/demo is not executable: No such file or directory"; exit 1'
(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh" >/dev/null)
make_stub "$bins" systemd-analyze 'printf "%s\n" "/usr/lib/systemd/system/apt-daily.service:12: Unknown key" "demo.service:3: Unknown key" "demo.service: Command /opt/demo is not executable: No such file or directory"; exit 1'
unit_status=0
unit_out="$(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh")" || unit_status=$?
[[ "$unit_status" == 1 ]]
[[ "$unit_out" == "::error file=demo.service,title=estate-extras systemd::demo.service:3: Unknown key%0AFix: "*"Not a fix: "* ]]
for failure in '1|Failed to initialize manager: No medium found' '1|Failed to setup working directory: No space left on device' '1|' \
  '127|systemd-analyze: error while loading shared libraries: libsystemd-shared.so'; do
  exit_code="${failure%%|*}" message="${failure#*|}"
  make_stub "$bins" systemd-analyze "echo '$message'; exit $exit_code"
  : >"$tmp/output"
  start_status=0
  start_out="$(cd "$repo3" && PATH="$bins:$PATH" GITHUB_OUTPUT="$tmp/output" CHECKS=systemd MODE=enforcing bash "$run_sh")" || start_status=$?
  [[ "$start_status" == 1 && ! -s "$tmp/output" ]]
  [[ "$start_out" == *"::error title=estate-extras systemd::systemd-analyze judged no unit (exit $exit_code), so the systemd unit files were not checked: ${message:-no message}. Fix: "* ]]
done
printf '[Unit]\nDescription=Template\n' >"$repo3/demo@.service"
git -C "$repo3" add 'demo@.service'
make_stub "$bins" systemd-analyze 'printf "%s\n" "/usr/lib/systemd/system/apt-daily.service:12: Unknown key" "Unit demo@i.service has a bad unit file setting."; exit 1'
tpl_status=0
tpl_out="$(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh")" || tpl_status=$?
[[ "$tpl_status" == 1 ]]
[[ "$tpl_out" == *"::error file=demo@.service,title=estate-extras systemd::Unit demo@i.service has a bad unit file setting.%0AFix: "* ]]
git -C "$repo3" rm -f -q 'demo@.service'
printf '[Socket]\nListenStream=/run/demo.sock\n' >"$repo3/demo.socket"
git -C "$repo3" add demo.socket
make_stub "$bins" systemd-analyze 'case "$*" in *demo.socket) echo "demo.socket:3: Unknown key"; exit 1 ;; esac'
socket_status=0
socket_out="$(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh")" || socket_status=$?
[[ "$socket_status" == 1 ]]
[[ "$socket_out" == "::error file=demo.socket,title=estate-extras systemd::demo.socket:3: Unknown key%0AFix: "* ]]
make_stub "$bins" systemd-analyze 'case "$*" in *demo.socket) echo "demo.socket: service demo.service not loaded, socket cannot be started."; exit 1 ;; esac'
(cd "$repo3" && PATH="$bins:$PATH" CHECKS=systemd MODE=enforcing bash "$run_sh" >/dev/null)
git -C "$repo3" rm -f -q demo.socket
make_stub "$bins" systemd-analyze 'exit 0'

if command -v systemd-analyze >/dev/null 2>&1; then
  repo4="$tmp/drop-ins"
  git init -q "$repo4"
  mkdir -p "$repo4/units/demo.service.d" "$repo4/units/demo.socket.d" "$repo4/units/demo.timer.d" "$repo4/host/absent@.service.d" "$repo4/host/absent@-tmp.service.d" "$repo4/host/service.d"
  printf '[Service]\nExecStart=/bin/true\n' >"$repo4/units/demo.service"
  printf '[Socket]\nListenStream=/run/demo.sock\n' >"$repo4/units/demo.socket"
  printf '[Timer]\nOnCalendar=daily\n' >"$repo4/units/demo.timer"
  drop_in_cases=(
    'units/demo.service.d/a.conf|[Service]|MemoryHigh=1G|MemoryHighX=1G'
    'units/demo.service.d/b.conf|[Service]|Restart=always|RestartX=always'
    'units/demo.socket.d/a b.conf|[Socket]|Backlog=5|Backlog=many'
    'units/demo.timer.d/a.conf|[Timer]|OnCalendar=weekly|OnCalendar=weeklyy'
    'host/absent@.service.d/a.conf|[Service]|Environment=NAME=%i|EnvironmentX=NAME=%i'
    'host/absent@-tmp.service.d/a.conf|[Service]|WorkingDirectory=%I|WorkingDirectoryX=%I'
    'host/service.d/a.conf|[Service]|TimeoutStopSec=5|TimeoutStopSec=soon'
  )
  for drop_in_case in "${drop_in_cases[@]}"; do
    IFS='|' read -r file section valid invalid <<<"$drop_in_case"
    printf '%s\n%s\n' "$section" "$valid" >"$repo4/$file"
  done
  git -C "$repo4" add .
  (cd "$repo4" && CHECKS=systemd MODE=enforcing bash "$run_sh" >/dev/null)
  for drop_in_case in "${drop_in_cases[@]}"; do
    IFS='|' read -r file section valid invalid <<<"$drop_in_case"
    printf '%s\n%s\n' "$section" "$invalid" >"$repo4/$file"
    drop_in_status=0
    drop_in_out="$(cd "$repo4" && CHECKS=systemd MODE=enforcing bash "$run_sh")" || drop_in_status=$?
    [[ "$drop_in_status" == 1 ]]
    [[ "$drop_in_out" == "::error file=$file,title=estate-extras systemd::$file:2: "*"%0AFix: "*"check-estate-extras: 1 finding(s), 1 of them blocking." ]]
    printf '%s\n%s\n' "$section" "$valid" >"$repo4/$file"
  done
fi

core_bins="$tmp/core-bins"
mkdir -p "$core_bins"
for tool in bash cat chmod dirname git mktemp rm sort; do
  ln -s "$(command -v "$tool")" "$core_bins/$tool"
done
awk_count="$(git -C "$repo2" ls-files -- '*.awk' | wc -l)"
: >"$tmp/output"
missing_status=0
missing_out="$(cd "$repo2" && PATH="$core_bins" GITHUB_OUTPUT="$tmp/output" CHECKS=awk MODE=enforcing bash "$run_sh")" || missing_status=$?
[[ "$missing_status" == 1 && ! -s "$tmp/output" ]]
[[ "$missing_out" == "::error title=estate-extras awk::gawk is missing and could not be installed, so $((awk_count)) tracked .awk file(s) were not checked. Fix: "*"check-estate-extras: 1 finding(s), 1 of them blocking." ]]
missing_out="$(cd "$repo3" && PATH="$core_bins" RUNNER_TEMP="" CHECKS="systemd chezmoi" MODE=advisory bash "$run_sh")"
[[ "$missing_out" == *"::warning title=estate-extras systemd::systemd-analyze is missing, so 1 systemd unit file(s) were not checked. Fix: "* ]]
[[ "$missing_out" == *"::warning title=estate-extras chezmoi::chezmoi is missing, so 1 template file(s) were not checked. Fix: "* ]]
[[ "$missing_out" == *"check-estate-extras: 2 finding(s), 0 of them blocking." ]]

git -C "$repo2" rm -f -q bad.awk
apt_bins="$tmp/apt-bins"
cp -R "$core_bins" "$apt_bins"
export APT_CALLS="$tmp/apt-calls" APT_BINS="$apt_bins"
make_stub "$apt_bins" sudo 'while [[ "$1" != apt-get ]]; do shift; done; "$@"'
make_stub "$apt_bins" apt-get "$(
  cat <<'STUB'
if [[ " $* " == *" update "* ]]; then echo update >"$APT_CALLS"; exit 0; fi
[[ -s "$APT_CALLS" ]] || exit 100
printf '#!/usr/bin/env bash\nexit 0\n' >"$APT_BINS/gawk"
chmod +x "$APT_BINS/gawk"
STUB
)"
(cd "$repo2" && PATH="$apt_bins" CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)

no_repo="$tmp/no-repo"
mkdir "$no_repo"
no_repo_status=0
no_repo_out="$(cd "$no_repo" && CHECKS=auto MODE=enforcing bash "$run_sh" 2>/dev/null)" || no_repo_status=$?
[[ "$no_repo_status" == 2 ]]
[[ "$no_repo_out" == "::error::check-estate-extras: git could not list the tracked files"* ]]

echo "check-estate-extras tests passed"
