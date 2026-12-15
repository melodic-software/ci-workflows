#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

runtime_root="${RUNNER_TEMP:-/tmp}/ci-workflows"
if [[ -n "${FACTORY_CHECK_TOOLS_DIR:-}" ]]; then
  tools_parent="$(dirname -- "$FACTORY_CHECK_TOOLS_DIR")"
  if ! work_tree="$(git -C "$tools_parent" rev-parse --show-toplevel 2>/dev/null)"; then
    echo "::error::FACTORY_CHECK_TOOLS_DIR must be a subdirectory of the checkout, got '$FACTORY_CHECK_TOOLS_DIR'." >&2
    exit 1
  fi
  work_tree="$(cd "$work_tree" && pwd -P)"
  if [[ -n "${GITHUB_WORKSPACE:-}" && "$work_tree" != "$(cd "$GITHUB_WORKSPACE" && pwd -P)" ]]; then
    echo "::error::FACTORY_CHECK_TOOLS_DIR must be a subdirectory of the checkout, got '$FACTORY_CHECK_TOOLS_DIR'." >&2
    exit 1
  fi
  if [[ -e "$FACTORY_CHECK_TOOLS_DIR" || -L "$FACTORY_CHECK_TOOLS_DIR" ]]; then
    echo "::error::FACTORY_CHECK_TOOLS_DIR '$FACTORY_CHECK_TOOLS_DIR' already exists; the check tool directory must be created fresh." >&2
    exit 1
  fi
  install -d -m 0755 -- "$FACTORY_CHECK_TOOLS_DIR"
  runtime_root="$(cd "$FACTORY_CHECK_TOOLS_DIR" && pwd -P)"
  relative_dir="${runtime_root#"$work_tree"/}"
  printf '*\n' >"$runtime_root/.gitignore"
  exclude_file="$(git -C "$work_tree" rev-parse --path-format=absolute --git-path info/exclude)"
  install -d -m 0755 -- "$(dirname -- "$exclude_file")"
  if [[ ! -f "$exclude_file" ]] || ! grep -Fqx -- "/$relative_dir/" "$exclude_file"; then
    if [[ -s "$exclude_file" && -n "$(tail -c 1 -- "$exclude_file")" ]]; then
      printf '\n' >>"$exclude_file"
    fi
    printf '/%s/\n' "$relative_dir" >>"$exclude_file"
  fi
fi

raw_tools="${FACTORY_CHECK_TOOLS:-}"
if [[ -z "${raw_tools//[[:space:]]/}" || "$raw_tools" == "[]" ]]; then
  exit 0
fi

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
actions_root="$(cd "$action_dir/.." && pwd)"
installer="$actions_root/_shared/install-release.sh"
bin_dir="$runtime_root/bin"
cache_root="${RUNNER_TEMP:-/tmp}/ci-workflows-release-cache"
pytest_version="9.2.0"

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
    ruff)
      local want=""
      want="$(read_action_default "$actions_root/ruff/action.yml" version)"
      have="$(ruff --version 2>/dev/null | awk 'NR == 1 { print $2 }' || true)"
      [[ -n "$want" ]] && version_ge "$have" "$want"
      return
      ;;
    markdownlint-cli2)
      local want=""
      want="$(read_action_default "$actions_root/markdownlint/action.yml" version)"
      have="$(markdownlint-cli2 --help 2>/dev/null | awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i ~ /^v?[0-9]+\.[0-9]+/) { print $i; exit } }' || true)"
      [[ -n "$want" ]] && version_ge "$have" "$want"
      return
      ;;
    pyright)
      local want=""
      want="$(read_action_default "$actions_root/pyright/action.yml" version)"
      have="$(pyright --version 2>/dev/null | awk 'NR == 1 { print $NF }' || true)"
      [[ -n "$want" ]] && version_ge "$have" "$want"
      return
      ;;
    pytest)
      have="$(pytest --version 2>/dev/null | awk 'NR == 1 { print $2 }' || true)"
      version_ge "$have" "$pytest_version"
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
      UV_TOOL_DIR="$runtime_root/uv-tools" UV_PYTHON_INSTALL_DIR="$runtime_root/uv-python" UV_TOOL_BIN_DIR="$bin_dir" uv tool install --quiet "ruff==${version}"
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

install_npm_tool() {
  local tool="$1"
  local action_name="$2"
  local pkg="$3"
  local action_file="$actions_root/$action_name/action.yml"
  local version
  version="$(read_action_default "$action_file" version)"
  if [[ -z "$version" ]]; then
    echo "Warning: missing pinned version for '$tool' in $action_file" >&2
    return 1
  fi
  local prefix="$runtime_root/npm-${tool}-${version}"
  local tool_bin="$prefix/node_modules/.bin"
  if [[ -x "$tool_bin/$tool" ]]; then
    append_github_path "$tool_bin"
    return 0
  fi
  if ! command -v npm >/dev/null 2>&1; then
    echo "Warning: npm is unavailable to install ${pkg}@${version}" >&2
    return 1
  fi
  install -d -m 0755 -- "$prefix"
  (
    cd "$prefix"
    npm install --no-save --no-audit --no-fund --ignore-scripts --prefix "$prefix" "${pkg}@${version}" >/dev/null
  )
  if [[ ! -x "$tool_bin/$tool" ]]; then
    echo "Warning: ${pkg}@${version} did not provide $tool" >&2
    return 1
  fi
  append_github_path "$tool_bin"
}

install_pytest_tool() {
  install -d -m 0755 -- "$bin_dir"
  local work
  work="$(mktemp -d "$runtime_root/install-pytest.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' RETURN
  if command -v uv >/dev/null 2>&1; then
    (
      cd "$work"
      UV_TOOL_DIR="$runtime_root/uv-tools" UV_PYTHON_INSTALL_DIR="$runtime_root/uv-python" UV_TOOL_BIN_DIR="$bin_dir" uv tool install --quiet "pytest==${pytest_version}"
    )
    append_github_path "$bin_dir"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    local venv_dir="$runtime_root/venv-pytest-${pytest_version}"
    (
      cd "$work"
      PYTHONSAFEPATH=1 python3 -I -m venv "$venv_dir"
      PYTHONSAFEPATH=1 "$venv_dir/bin/python" -I -m pip install --quiet --disable-pip-version-check "pytest==${pytest_version}"
    )
    if [[ -x "$venv_dir/bin/pytest" ]]; then
      append_github_path "$venv_dir/bin"
      return 0
    fi
  fi
  echo "Warning: neither uv nor python3 is available to install pytest==${pytest_version}" >&2
  return 1
}

ensure_optional_tool() {
  local tool="$1"
  shift
  set +e
  tool_satisfies_floor "$tool"
  local sat=$?
  set -e
  if ((sat == 0)); then
    return 0
  fi
  set +e
  (
    set -euo pipefail
    "$@"
  )
  local rc=$?
  set -e
  if ((rc != 0)); then
    echo "Warning: failed to install optional check tool '${tool}'; continuing without it." >&2
  fi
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
      ensure_optional_tool "$tool" install_release_tool "$tool"
      ;;
    ruff)
      ensure_optional_tool ruff install_ruff_tool
      ;;
    zip)
      ensure_optional_tool zip install_zip_tool
      ;;
    markdownlint-cli2)
      ensure_optional_tool markdownlint-cli2 install_npm_tool "markdownlint-cli2" "markdownlint" "markdownlint-cli2"
      ;;
    pyright)
      ensure_optional_tool pyright install_npm_tool "pyright" "pyright" "pyright"
      ;;
    pytest)
      ensure_optional_tool pytest install_pytest_tool
      ;;
    *)
      echo "Warning: ignoring unallowlisted check tool '${tool}'." >&2
      ;;
  esac
done
