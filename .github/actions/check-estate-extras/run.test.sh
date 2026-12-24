#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
run_sh="$here/run.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

init_repo() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" config user.name "CI Test"
  git -C "$dir" config user.email "ci-test@example.invalid"
}

make_stub() {
  local bin_dir="$1" name="$2" body="$3"
  mkdir -p "$bin_dir"
  printf '#!/usr/bin/env bash\n%s\n' "$body" >"$bin_dir/$name"
  chmod +x "$bin_dir/$name"
}

repo1="$tmp/empty"
init_repo "$repo1"
out="$(cd "$repo1" && CHECKS=auto MODE=enforcing bash "$run_sh")"
[[ "$out" == *"passed"* ]]

repo2="$tmp/awk"
init_repo "$repo2"
cat >"$repo2/good.awk" <<'EOF'
BEGIN { print "ok" }
EOF
git -C "$repo2" add good.awk
bins="$tmp/bins"
mkdir -p "$bins"
cat <<'STUB' >"$bins/gawk"
#!/usr/bin/env bash
for a in "$@"; do
  if [[ "$a" == *bad.awk ]]; then echo "gawk: fatal: syntax error" >&2; exit 1; fi
done
exit 0
STUB
chmod +x "$bins/gawk"
(cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null)

printf 'BEGIN { broken(\n' >"$repo2/bad.awk"
git -C "$repo2" add bad.awk
if (cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=enforcing bash "$run_sh" >/dev/null 2>&1); then
  echo "expected bad.awk to fail enforcing mode" >&2
  exit 1
fi
advisory_out="$(cd "$repo2" && PATH="$bins:$PATH" CHECKS=awk MODE=advisory bash "$run_sh")"
[[ "$advisory_out" == *"::warning file=bad.awk,title=estate-extras awk::"* ]]

repo3="$tmp/extras"
init_repo "$repo3"
printf 'SELECT 1;\n' >"$repo3/query.sql"
printf '[Unit]\nDescription=Test\n' >"$repo3/demo.service"
printf 'echo "ok"\n' >"$repo3/init.sh.tmpl"
git -C "$repo3" add query.sql demo.service init.sh.tmpl

make_stub "$bins" sqruff 'exit 0'
make_stub "$bins" systemd-analyze 'exit 0'
make_stub "$bins" chezmoi 'cat'

(cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS="sql,systemd,chezmoi" MODE=enforcing bash "$run_sh" >/dev/null)

printf 'if then fi\n' >"$repo3/broken.sh.tmpl"
git -C "$repo3" add broken.sh.tmpl
if (cd "$repo3" && PATH="$bins:$PATH" RUNNER_TEMP="$tmp" CHECKS=chezmoi MODE=enforcing bash "$run_sh" >/dev/null 2>&1); then
  echo "expected broken.sh.tmpl rendered bash syntax error to fail" >&2
  exit 1
fi

echo "check-estate-extras tests passed"
