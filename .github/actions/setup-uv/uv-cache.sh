#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

mode="${1:-}"
action_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
action_yml="$action_dir/action.yml"
runner_os="${RUNNER_OS:-}"
runner_arch="${RUNNER_ARCH:-}"
runner_temp="${RUNNER_TEMP:-}"

extract_dir=""
tmp_asset=""
cleanup() {
  if [[ -n "$extract_dir" ]]; then
    rm -rf -- "$extract_dir"
  fi
  if [[ -n "$tmp_asset" ]]; then
    rm -f -- "$tmp_asset"
  fi
}
trap cleanup EXIT

emit_hit() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'hit=%s\n' "$1" >>"$GITHUB_OUTPUT"
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

read_uv_pins() {
  pinned_version=""
  expected_checksum=""
  uv_triple=""
  [[ -r "$action_yml" ]] || return 0
  local line
  while IFS= read -r line; do
    if [[ -z "$pinned_version" && "$line" =~ ^[[:space:]]+version:[[:space:]]*([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]*$ ]]; then
      pinned_version="${BASH_REMATCH[1]}"
    fi
    if [[ -z "$expected_checksum" && "$runner_os/$runner_arch" == "Linux/X64" && "$line" =~ \'Linux/X64\'[[:space:]]*\&\&[[:space:]]*\'([0-9a-f]{64})\' ]]; then
      expected_checksum="${BASH_REMATCH[1]}"
      uv_triple="x86_64-unknown-linux-gnu"
    elif [[ -z "$expected_checksum" && "$runner_os/$runner_arch" == "Linux/ARM64" && "$line" =~ \'Linux/ARM64\'[[:space:]]*\&\&[[:space:]]*\'([0-9a-f]{64})\' ]]; then
      expected_checksum="${BASH_REMATCH[1]}"
      uv_triple="aarch64-unknown-linux-gnu"
    fi
  done <"$action_yml"
}

check_trusted_cache_writer() {
  is_trusted_writer=false
  if [[ "${SAVE_CACHE:-true}" == "false" ]]; then
    return 0
  fi
  local event="${EVENT_NAME:-}"
  local ref="${GITHUB_REF:-}"
  local default_branch="${DEFAULT_BRANCH:-}"
  if [[ "$event" == pull_request* ]]; then
    return 0
  fi
  if [[ "$event" == "schedule" || (-n "$default_branch" && "$ref" == "refs/heads/${default_branch}") ]]; then
    is_trusted_writer=true
  fi
}

reuse_cached_uv() {
  read_uv_pins
  if [[ -z "$runner_temp" || -z "$pinned_version" || -z "$expected_checksum" || -z "$uv_triple" ]]; then
    emit_hit false
    return 0
  fi

  local cache_dir="$runner_temp/ci-workflows-release-cache/uv"
  local cache_asset="$cache_dir/asset.tar.gz"
  if [[ -L "$cache_dir" || -L "$cache_asset" || ! -f "$cache_asset" ]]; then
    emit_hit false
    return 0
  fi

  local actual_sha
  actual_sha="$(sha256_file "$cache_asset")"
  if [[ "$actual_sha" != "$expected_checksum" ]]; then
    emit_hit false
    return 0
  fi

  extract_dir="$(mktemp -d "$runner_temp/uv-extract.XXXXXX")"
  if ! tar -xzf "$cache_asset" -C "$extract_dir" 2>/dev/null; then
    emit_hit false
    return 0
  fi

  local extracted_uv extracted_uvx bin_dir
  extracted_uv="$(find "$extract_dir" -maxdepth 2 -type f -name uv | head -n 1 || true)"
  extracted_uvx="$(find "$extract_dir" -maxdepth 2 -type f -name uvx | head -n 1 || true)"
  if [[ -z "$extracted_uv" || -z "$extracted_uvx" || -L "$extracted_uv" || -L "$extracted_uvx" ]]; then
    emit_hit false
    return 0
  fi

  bin_dir="$runner_temp/ci-workflows/bin"
  mkdir -p -- "$bin_dir"
  install -m 0755 "$extracted_uv" "$bin_dir/uv"
  install -m 0755 "$extracted_uvx" "$bin_dir/uvx"
  rm -rf -- "$extract_dir"
  extract_dir=""

  if [[ -n "${PYTHON_VERSION:-}" ]]; then
    if ! (cd "$runner_temp" && "$bin_dir/uv" python find --no-config --no-project --managed-python "$PYTHON_VERSION" >/dev/null 2>&1); then
      if ! (cd "$runner_temp" && "$bin_dir/uv" python install --no-config "$PYTHON_VERSION" >/dev/null 2>&1); then
        emit_hit false
        return 0
      fi
    fi
    if [[ -n "${GITHUB_ENV:-}" ]]; then
      printf 'UV_PYTHON=%s\n' "$PYTHON_VERSION" >>"$GITHUB_ENV"
    fi
  fi

  if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "$bin_dir" >>"$GITHUB_PATH"
  fi
  echo "Reusing verified cached uv ${pinned_version} (${runner_os}/${runner_arch}) tarball"
  emit_hit true
}

save_cached_uv() {
  check_trusted_cache_writer
  if [[ "$is_trusted_writer" != true ]]; then
    return 0
  fi
  read_uv_pins
  if [[ -z "$runner_temp" || -z "$pinned_version" || -z "$expected_checksum" || -z "$uv_triple" ]]; then
    return 0
  fi

  local cache_dir="$runner_temp/ci-workflows-release-cache/uv"
  local cache_asset="$cache_dir/asset.tar.gz"
  if [[ ! -L "$cache_dir" && ! -L "$cache_asset" && -f "$cache_asset" ]]; then
    local existing_sha
    existing_sha="$(sha256_file "$cache_asset")"
    if [[ "$existing_sha" == "$expected_checksum" ]]; then
      return 0
    fi
  fi

  local url="${UV_RELEASE_URL:-https://github.com/astral-sh/uv/releases/download/${pinned_version}/uv-${uv_triple}.tar.gz}"
  mkdir -p -- "$cache_dir"
  tmp_asset="$(mktemp "$cache_dir/.asset.XXXXXX")"

  if ! curl -fsSL --connect-timeout 10 --max-time 120 --retry 3 --retry-all-errors --retry-max-time 180 -o "$tmp_asset" "$url"; then
    echo "::warning::setup-uv: failed to download uv ${pinned_version} (${runner_os}/${runner_arch}) tarball for cache warming." >&2
    return 1
  fi

  local actual_sha
  actual_sha="$(sha256_file "$tmp_asset")"
  if [[ "$actual_sha" != "$expected_checksum" ]]; then
    echo "::warning::setup-uv: checksum mismatch while caching uv ${pinned_version} (${runner_os}/${runner_arch}) tarball (expected ${expected_checksum}, got ${actual_sha})." >&2
    return 1
  fi

  mv -f -- "$tmp_asset" "$cache_asset"
  tmp_asset=""
}

case "$mode" in
  reuse) reuse_cached_uv ;;
  save) save_cached_uv ;;
  *)
    echo "::error::setup-uv/uv-cache.sh: expected 'reuse' or 'save', got '${mode}'" >&2
    exit 1
    ;;
esac
