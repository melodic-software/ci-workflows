#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
actions_root="$(cd -- "$action_dir/.." && pwd)"
cache_root="${RUNNER_TEMP:?}/ci-workflows-release-cache"
mkdir -p -- "$cache_root"

read_default() {
  local file="$1" input="$2"
  awk -v k="  $input:" '$0 == k { f=1; next } f && /^  [^ ]/ { f=0 } f && /^    default:/ { gsub(/^    default:[[:space:]]*|\x27|"/, ""); print; exit }' "$file"
}

read_env_field() {
  local file="$1" key="$2"
  awk -v k="$key:" '$1 == k { print $2; exit }' "$file"
}

if [[ "${PREWARM_PRINT_PINS:-}" == "true" ]]; then
  lychee_yml="$actions_root/install-lychee/action.yml"
  printf 'lychee.version=%s\n' "$(read_default "$lychee_yml" version)"
  printf 'lychee.sha256=%s\n' "$(read_default "$lychee_yml" sha256)"
  printf 'lychee.sha256_arm64=%s\n' "$(read_env_field "$lychee_yml" SHA256_ARM64)"
  shfmt_yml="$actions_root/shfmt/action.yml"
  printf 'shfmt.version=%s\n' "$(read_default "$shfmt_yml" version)"
  printf 'shfmt.sha256=%s\n' "$(read_default "$shfmt_yml" sha256)"
  printf 'shfmt.sha256_arm64=%s\n' "$(read_env_field "$shfmt_yml" SHA256_ARM64)"
  exit 0
fi

incomplete="false"
record_failure() {
  local tool="$1"
  echo "::warning::setup-check-tool-cache: pre-warm failed for ${tool}; skipping exact-key cache save so a subsequent run retries." >&2
  incomplete="true"
}

if ! bash "$actions_root/run-automation-core/ensure-runtime-deps.sh" >/dev/null; then
  record_failure "automation-core-npm-cache"
fi

prewarm_archive() {
  local name="$1" url="$2" sha="$3" url_arm64="$4" sha_arm64="$5" member="$6" member_arm64="$7" strip="$8"
  local target_dir="$cache_root/$name"
  local expected_sha="$sha"
  if [[ "${RUNNER_OS:-}" == Linux && "${RUNNER_ARCH:-}" == ARM64 && -n "$sha_arm64" ]]; then
    expected_sha="$sha_arm64"
  fi
  if [[ -f "$target_dir/asset" ]] && printf '%s  %s\n' "$expected_sha" "$target_dir/asset" | sha256sum -c - >/dev/null 2>&1; then
    return 0
  fi
  URL="$url" SHA256="$sha" URL_ARM64="$url_arm64" SHA256_ARM64="$sha_arm64" \
    BIN="$name" ARCHIVE_MEMBER="$member" ARCHIVE_MEMBER_ARM64="$member_arm64" \
    STRIP_COMPONENTS="$strip" ASSET_CACHE_DIR="$target_dir" \
    bash "$actions_root/_shared/install-release.sh" >/dev/null
}

lychee_yml="$actions_root/install-lychee/action.yml"
lychee_ver="$(read_default "$lychee_yml" version)"
lychee_sha="$(read_default "$lychee_yml" sha256)"
lychee_sha_arm="$(read_env_field "$lychee_yml" SHA256_ARM64)"
prewarm_archive \
  "lychee" \
  "https://github.com/lycheeverse/lychee/releases/download/lychee-v${lychee_ver}/lychee-x86_64-unknown-linux-gnu.tar.gz" \
  "$lychee_sha" \
  "https://github.com/lycheeverse/lychee/releases/download/lychee-v${lychee_ver}/lychee-aarch64-unknown-linux-gnu.tar.gz" \
  "$lychee_sha_arm" \
  "lychee-x86_64-unknown-linux-gnu/lychee" \
  "lychee-aarch64-unknown-linux-gnu/lychee" \
  "1" &
lychee_pid=$!

shfmt_pid=""
shfmt_yml="$actions_root/shfmt/action.yml"
if [[ -f "$shfmt_yml" ]]; then
  shfmt_ver="$(read_default "$shfmt_yml" version)"
  shfmt_sha="$(read_default "$shfmt_yml" sha256)"
  shfmt_sha_arm="$(read_env_field "$shfmt_yml" SHA256_ARM64)"
  prewarm_archive \
    "shfmt" \
    "https://github.com/mvdan/sh/releases/download/v${shfmt_ver}/shfmt_v${shfmt_ver}_linux_amd64" \
    "$shfmt_sha" \
    "https://github.com/mvdan/sh/releases/download/v${shfmt_ver}/shfmt_v${shfmt_ver}_linux_arm64" \
    "$shfmt_sha_arm" \
    "" "" "0" &
  shfmt_pid=$!
fi

if ! wait "$lychee_pid"; then
  record_failure "lychee"
fi
if [[ -n "$shfmt_pid" ]] && ! wait "$shfmt_pid"; then
  record_failure "shfmt"
fi

if ! EVENT_NAME="schedule" bash "$actions_root/setup-uv/uv-cache.sh" save >/dev/null; then
  record_failure "uv"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'incomplete=%s\n' "$incomplete" >>"$GITHUB_OUTPUT"
fi
