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
  (cd "$repo2" && CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)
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
printf 'SELECT 1;\n' >"$repo3/query.sql"
printf '[Unit]\nDescription=Test\n' >"$repo3/demo.service"
printf 'if then fi\n' >"$repo3/broken.sh.tmpl"
git -C "$repo3" add query.sql demo.service broken.sh.tmpl

make_stub "$bins" sqruff 'exit 0'
make_stub "$bins" systemd-analyze 'exit 0'
make_stub "$bins" chezmoi 'cat'

(cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS=auto MODE=enforcing bash "$run_sh" >/dev/null)

if (cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS=chezmoi MODE=enforcing bash "$run_sh" >/dev/null 2>&1); then
  echo "expected explicit chezmoi opt-in to catch broken.sh.tmpl" >&2
  exit 1
fi

printf 'echo "ok"\n' >"$repo3/broken.sh.tmpl"
git -C "$repo3" add broken.sh.tmpl
(cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS="sql,systemd,chezmoi" MODE=enforcing bash "$run_sh" >/dev/null)

advisory_sql="$(cd "$repo3" && PATH="/usr/bin:/bin" RUNNER_TEMP="" SQRUFF_SHA256="bad" CHECKS=sql MODE=advisory bash "$run_sh")"
[[ "$advisory_sql" == *"::warning title=estate-extras sql::failed to install sqruff:"* ]]

core_bins="$tmp/core-bins"
mkdir -p "$core_bins"
for tool in bash dirname git mktemp rm sort; do
  ln -s "$(command -v "$tool")" "$core_bins/$tool"
done
awk_count="$(git -C "$repo2" ls-files -- '*.awk' | wc -l)"
missing_status=0
missing_out="$(cd "$repo2" && PATH="$core_bins" CHECKS=awk MODE=enforcing bash "$run_sh")" || missing_status=$?
[[ "$missing_status" == 1 ]]
[[ "$missing_out" == "::error title=estate-extras awk::gawk is required to lint $((awk_count)) tracked .awk file(s)
check-estate-extras (enforcing): 1 finding(s)." ]]
missing_out="$(cd "$repo3" && PATH="$core_bins" RUNNER_TEMP="" CHECKS="sql systemd chezmoi" MODE=advisory bash "$run_sh")"
[[ "$missing_out" == "::warning title=estate-extras sql::failed to install sqruff: RUNNER_TEMP is required
::warning title=estate-extras systemd::systemd-analyze is required to verify 1 systemd unit file(s)
::warning title=estate-extras chezmoi::chezmoi is required to validate 1 template file(s)
check-estate-extras (advisory): 3 finding(s)." ]]

no_repo="$tmp/no-repo"
mkdir "$no_repo"
no_repo_status=0
no_repo_out="$(cd "$no_repo" && CHECKS=auto MODE=enforcing bash "$run_sh" 2>/dev/null)" || no_repo_status=$?
[[ "$no_repo_status" == 2 ]]
[[ "$no_repo_out" == "::error::check-estate-extras: git could not list the tracked files"* ]]

echo "check-estate-extras tests passed"
