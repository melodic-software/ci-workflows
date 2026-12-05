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

version_ge() {
  local have="${1#v}"
  local want="${2#v}"
  have="${have%%[^0-9.]*}"
  want="${want%%[^0-9.]*}"
  local h1 h2 h3 w1 w2 w3
  IFS=. read -r h1 h2 h3 <<<"$have"
  IFS=. read -r w1 w2 w3 <<<"$want"
  h1="${h1:-0}"
  h2="${h2:-0}"
  h3="${h3:-0}"
  w1="${w1:-0}"
  w2="${w2:-0}"
  w3="${w3:-0}"
  if [[ ! "$h1" =~ ^[0-9]+$ || ! "$h2" =~ ^[0-9]+$ || ! "$h3" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if ((10#$h1 != 10#$w1)); then
    ((10#$h1 > 10#$w1))
    return
  fi
  if ((10#$h2 != 10#$w2)); then
    ((10#$h2 > 10#$w2))
    return
  fi
  ((10#$h3 >= 10#$w3))
}

tool_satisfies_floor() {
  local tool="$1"
  if ! command -v "$tool" >/dev/null 2>&1; then
    return 1
  fi
  local have=""
  case "$tool" in
    shellcheck)
      have="$(shellcheck --version 2>/dev/null | awk '/^version:[[:space:]]*/ { print $2; exit }' || true)"
      version_ge "$have" "0.10.0"
      return
      ;;
    shfmt)
      have="$(shfmt --version 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
      version_ge "$have" "3.14.1"
      return
      ;;
    *)
      return 0
      ;;
  esac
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
  local work
  work="$(mktemp -d "$runtime_root/install-ruff.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' RETURN
  if command -v uv >/dev/null 2>&1; then
    (
      cd "$work"
      UV_TOOL_BIN_DIR="$bin_dir" uv tool install --quiet "ruff==${version}"
    )
    append_github_path "$bin_dir"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    local py_dir="$runtime_root/py-ruff"
    (
      cd "$work"
      PYTHONSAFEPATH=1 python3 -I -m pip install --quiet --disable-pip-version-check --target "$py_dir" "ruff==${version}"
    )
    if [[ -x "$py_dir/bin/ruff" ]]; then
      install -m 0755 -- "$py_dir/bin/ruff" "$bin_dir/ruff"
      append_github_path "$bin_dir"
      return 0
    fi
  fi
  echo "Warning: neither uv nor python3 pip is available to install ruff==${version}" >&2
  return 1
}

install_zip_tool() {
  if ! command -v apt-get >/dev/null 2>&1 || ! command -v dpkg-deb >/dev/null 2>&1; then
    echo "Warning: apt-get/dpkg-deb unavailable to install zip without root" >&2
    return 1
  fi
  install -d -m 0755 -- "$bin_dir"
  local work
  work="$(mktemp -d "$runtime_root/install-zip.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' RETURN
  (
    cd "$work"
    apt-get download -qq zip
    dpkg-deb -x zip_*.deb "$work/extract"
  )
  if [[ ! -x "$work/extract/usr/bin/zip" ]]; then
    echo "Warning: zip package did not provide usr/bin/zip" >&2
    return 1
  fi
  install -m 0755 -- "$work/extract/usr/bin/zip" "$bin_dir/zip"
  append_github_path "$bin_dir"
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
      set +e
      tool_satisfies_floor "$tool"
      sat=$?
      set -e
      if ((sat == 0)); then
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
    zip)
      if command -v zip >/dev/null 2>&1; then
        continue
      fi
      set +e
      (
        set -euo pipefail
        install_zip_tool
      )
      rc=$?
      set -e
      if ((rc != 0)); then
        echo "Warning: failed to install optional check tool 'zip'; continuing without it." >&2
      fi
      ;;
    *)
      echo "Warning: ignoring unallowlisted check tool '${tool}'." >&2
      ;;
  esac
done
