#!/usr/bin/env bash
set -euo pipefail

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
action_root="${AUTOMATION_CORE_ACTION_ROOT:-$(cd "${action_dir}/../../.." && pwd)}"

lock_file="${action_root}/package-lock.json"
root_pkg="${action_root}/package.json"
cache_root="${AUTOMATION_RUNTIME_DEPS_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/automation-core-deps}"
cache_dir=""

if [[ -f "$lock_file" ]]; then
  if command -v sha256sum >/dev/null 2>&1; then
    lock_hash="$(sha256sum "$lock_file" | awk '{print $1}')"
  else
    lock_hash="$(shasum -a 256 "$lock_file" | awk '{print $1}')"
  fi
  cache_dir="${cache_root}/${lock_hash}"
  if [[ -f "${cache_dir}/.ready" && -d "${cache_dir}/node_modules/ajv" && -d "${cache_dir}/node_modules/ajv-formats" ]]; then
    printf '%s\n' "$cache_dir"
    exit 0
  fi
fi

if node -e 'import("node:module").then((m) => m.createRequire(process.argv[1]).resolve("ajv/dist/2020.js"))' \
  "${action_root}/packages/automation-core/package.json" >/dev/null 2>&1; then
  exit 0
fi

if [[ ! -f "$lock_file" || ! -f "$root_pkg" ]]; then
  echo "Missing package manifest or package-lock.json under ${action_root}" >&2
  exit 1
fi

mkdir -p "$cache_root"
chmod 700 "$cache_root" 2>/dev/null || true
lock_dir="${cache_dir}.lock"
lock_owner="${lock_dir}/owner.$$-${RANDOM}"
owns_lock=0
staging_dir=""
refresh_pid=""

release_lock() {
  rm -f "$@" 2>/dev/null || true
  rmdir "$lock_dir" 2>/dev/null || true
}

try_lock() {
  mkdir "$lock_dir" 2>/dev/null || return 0
  if printf '' 2>/dev/null >"$lock_owner"; then
    local owners=("$lock_dir"/*)
    if [[ "${owners[*]}" == "$lock_owner" ]]; then
      owns_lock=1
      return 0
    fi
  fi
  release_lock "$lock_owner"
}

refresh_lock() {
  while sleep 30 && kill -0 "$$" && [[ -e "$lock_owner" ]]; do
    touch -c "$lock_dir"
  done
}

cleanup() {
  if [[ -n "$refresh_pid" ]]; then
    kill "$refresh_pid" 2>/dev/null || true
  fi
  if [[ -n "$staging_dir" && -d "$staging_dir" ]]; then
    rm -rf "$staging_dir"
  fi
  if [[ -e "$lock_owner" ]]; then
    release_lock "$lock_owner"
  fi
}
trap cleanup EXIT

attempts=0
try_lock
while [[ "$owns_lock" == "0" ]]; do
  attempts=$((attempts + 1))
  if [[ "$attempts" -ge 6000 ]]; then
    echo "Timed out waiting for runtime dependency provisioning lock: ${lock_dir}" >&2
    exit 1
  fi
  if ((attempts % 100 == 0)); then
    seen_owners=("$lock_dir"/*)
    if [[ -n "$(find "$lock_dir" -maxdepth 0 -mmin +2 2>/dev/null)" ]]; then
      release_lock "${seen_owners[@]}"
    fi
  fi
  sleep 0.05
  try_lock
done
refresh_lock >/dev/null 2>&1 &
refresh_pid=$!

if [[ -f "${cache_dir}/.ready" && -d "${cache_dir}/node_modules/ajv" && -d "${cache_dir}/node_modules/ajv-formats" ]]; then
  printf '%s\n' "$cache_dir"
  exit 0
fi

staging_dir="$(mktemp -d "${cache_root}/.staging.XXXXXXXX")"
cp "$root_pkg" "${staging_dir}/package.json"
cp "$lock_file" "${staging_dir}/package-lock.json"
for pkg_json in "${action_root}"/packages/*/package.json; do
  [[ -f "$pkg_json" ]] || continue
  pkg_name="$(basename "$(dirname "$pkg_json")")"
  mkdir -p "${staging_dir}/packages/${pkg_name}"
  cp "$pkg_json" "${staging_dir}/packages/${pkg_name}/package.json"
done

empty_npmrc="${staging_dir}/empty.npmrc"
: >"$empty_npmrc"
chmod 600 "$empty_npmrc"

(
  unset NPM_CONFIG_GLOBALCONFIG npm_config_globalconfig
  export NPM_CONFIG_USERCONFIG="$empty_npmrc"
  export npm_config_userconfig="$empty_npmrc"
  export NPM_CONFIG_IGNORE_SCRIPTS="true"
  export npm_config_ignore_scripts="true"
  if [[ -n "${RUNNER_TEMP:-}" ]]; then
    export npm_config_cache="${RUNNER_TEMP%/}/ci-workflows-release-cache/npm-cache"
    mkdir -p -- "$npm_config_cache"
  fi
  npm ci --prefix "$staging_dir" --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund >/dev/null
)

if ! node -e 'import("node:module").then((m) => m.createRequire(process.argv[1]).resolve("ajv/dist/2020.js"))' \
  "${staging_dir}/package.json" >/dev/null 2>&1; then
  echo "Failed to resolve ajv/dist/2020.js after installing runtime dependencies" >&2
  exit 1
fi

: >"${staging_dir}/.ready"
rm -rf "$cache_dir"
mv "$staging_dir" "$cache_dir"
staging_dir=""

printf '%s\n' "$cache_dir"
