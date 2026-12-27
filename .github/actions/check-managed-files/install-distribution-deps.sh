#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${STANDARDS_ROOT:?}"
dist_dir="${STANDARDS_ROOT%/}/distribution"
if [[ -d "$dist_dir/node_modules" ]]; then
  exit 0
fi

lock_file="$dist_dir/package-lock.json"
pkg_file="$dist_dir/package.json"
if [[ -z "${RUNNER_TEMP:-}" || ! -f "$lock_file" || ! -f "$pkg_file" ]]; then
  exit 1
fi

lock_hash="$(sha256sum "$lock_file" | awk '{print substr($1, 1, 16)}')"
cache_root="${RUNNER_TEMP%/}/ci-workflows-release-cache/standards-components"
cache_dir="$cache_root/distribution-$lock_hash"
ready_marker="$cache_dir/.ready"

if [[ -f "$ready_marker" && -d "$cache_dir/node_modules" ]]; then
  ln -s "$cache_dir/node_modules" "$dist_dir/node_modules" 2>/dev/null || true
  exit 0
fi

mkdir -p -- "$cache_root"
lock_dir="$cache_dir.lock"
attempts=0
while ! mkdir "$lock_dir" 2>/dev/null; do
  attempts=$((attempts + 1))
  if ((attempts >= 2400)); then
    exit 1
  fi
  sleep 0.05
done
cleanup() {
  rmdir "$lock_dir" 2>/dev/null || true
}
trap cleanup EXIT

if [[ -f "$ready_marker" && -d "$cache_dir/node_modules" ]]; then
  ln -s "$cache_dir/node_modules" "$dist_dir/node_modules" 2>/dev/null || true
  exit 0
fi

stage_dir="$(mktemp -d "$cache_root/.staging-distribution-XXXXXXXX")"
cp -- "$pkg_file" "$stage_dir/package.json"
cp -- "$lock_file" "$stage_dir/package-lock.json"
if ! npm ci --prefix "$stage_dir" --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000; then
  rm -rf -- "$stage_dir"
  exit 1
fi
printf 'ok\n' >"$stage_dir/.ready"
rm -rf -- "$cache_dir"
mv -- "$stage_dir" "$cache_dir"
for entry in "$cache_root"/distribution-*; do
  [[ -e "$entry" ]] || continue
  name="$(basename -- "$entry")"
  if [[ "$name" != "distribution-$lock_hash" && "$name" != *.lock ]]; then
    rm -rf -- "$entry"
  fi
done
ln -s "$cache_dir/node_modules" "$dist_dir/node_modules" 2>/dev/null || true
