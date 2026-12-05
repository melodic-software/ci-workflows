#!/usr/bin/env bash
set -euo pipefail

raw_tools="${FACTORY_CHECK_TOOLS:-}"
if [[ -z "${raw_tools//[[:space:]]/}" || "$raw_tools" == "[]" ]]; then
  exit 0
fi

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
actions_root="$(cd "$action_dir/.." && pwd)"
installer="$actions_root/_shared/install-release.sh"
runtime_root="${RUNNER_TEMP:-/tmp}/ci-workflows"
bin_dir="$runtime_root/bin"
cache_root="${RUNNER_TEMP:-/tmp}/ci-workflows-release-cache"

read_action_default() {
  local file="$1"
  local key="$2"
  awk -v k="$key" '
    $0 ~ "^  " k ":$" { in_key = 1; next }
    in_key && /^  [a-zA-Z0-9_-]+:/ { in_key = 0 }
    in_key && /^[[:space:]]+default:[[:space:]]*/ {
      sub(/^[[:space:]]+default:[[:space:]]*/, "")
      gsub(/["'\'']/, "")
      gsub(/[[:space:]]+$/, "")
      print
      exit
    }
  ' "$file"
}

append_github_path() {
  local dir="$1"
  if [[ -n "${GITHUB_PATH:-}" ]] &&
    [[ ":${PATH:-}:" != *":${dir}:"* ]] &&
    { [[ ! -f "$GITHUB_PATH" ]] || ! grep -Fqx -- "$dir" "$GITHUB_PATH"; }; then
    printf '%s\n' "$dir" >>"$GITHUB_PATH"
  fi
}

install_release_tool() {
  local tool="$1"
  local action_file="$actions_root/$tool/action.yml"
  local version sha256 url archive_member=""
  version="$(read_action_default "$action_file" version)"
  sha256="$(read_action_default "$action_file" sha256)"
  if [[ -z "$version" || -z "$sha256" ]]; then
    echo "Warning: missing pinned version or sha256 for '$tool' in $action_file" >&2
    return 1
  fi
  case "$tool" in
    shfmt)
      url="https://github.com/mvdan/sh/releases/download/v${version}/shfmt_v${version}_linux_amd64"
      ;;
    typos)
      url="https://github.com/crate-ci/typos/releases/download/v${version}/typos-v${version}-x86_64-unknown-linux-musl.tar.gz"
      archive_member="./typos"
      ;;
    shellcheck)
      url="https://github.com/koalaman/shellcheck/releases/download/v${version}/shellcheck-v${version}.linux.x86_64.tar.gz"
      archive_member="shellcheck-v${version}/shellcheck"
      ;;
    *)
      return 1
      ;;
  esac
  URL="$url" \
    SHA256="$sha256" \
    BIN="$tool" \
    ARCHIVE_MEMBER="$archive_member" \
    ASSET_CACHE_DIR="$cache_root/$tool" \
    bash "$installer"
}

install_ruff_tool() {
  local action_file="$actions_root/ruff/action.yml"
  local version
  version="$(read_action_default "$action_file" version)"
  if [[ -z "$version" ]]; then
    echo "Warning: missing pinned version for 'ruff' in $action_file" >&2
    return 1
  fi
  install -d -m 0755 -- "$bin_dir"
  if command -v uv >/dev/null 2>&1; then
    UV_TOOL_BIN_DIR="$bin_dir" uv tool install --quiet "ruff==${version}"
    append_github_path "$bin_dir"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    local py_dir="$runtime_root/py-ruff"
    python3 -m pip install --quiet --disable-pip-version-check --target "$py_dir" "ruff==${version}"
    if [[ -x "$py_dir/bin/ruff" ]]; then
      install -m 0755 -- "$py_dir/bin/ruff" "$bin_dir/ruff"
      append_github_path "$bin_dir"
      return 0
    fi
  fi
  echo "Warning: neither uv nor python3 pip is available to install ruff==${version}" >&2
  return 1
}

cleaned="${raw_tools//[\[\]\"\']/ }"
cleaned="${cleaned//,/ }"

declare -A seen=()
for tool in $cleaned; do
  if [[ -n "${seen[$tool]:-}" ]]; then
    continue
  fi
  seen["$tool"]=1

  case "$tool" in
    shfmt | typos | shellcheck)
      if command -v "$tool" >/dev/null 2>&1; then
        continue
      fi
      set +e
      (
        set -euo pipefail
        install_release_tool "$tool"
      )
      rc=$?
      set -e
      if ((rc != 0)); then
        echo "Warning: failed to install optional check tool '${tool}'; continuing without it." >&2
      fi
      ;;
    ruff)
      if command -v ruff >/dev/null 2>&1; then
        continue
      fi
      set +e
      (
        set -euo pipefail
        install_ruff_tool
      )
      rc=$?
      set -e
      if ((rc != 0)); then
        echo "Warning: failed to install optional check tool 'ruff'; continuing without it." >&2
      fi
      ;;
    *)
      echo "Warning: ignoring unallowlisted check tool '${tool}'." >&2
      ;;
  esac
done
