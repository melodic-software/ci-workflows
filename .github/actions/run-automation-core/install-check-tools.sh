#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

raw_tools="${AUTOMATION_CHECK_TOOLS:-}"
if [[ -z "${raw_tools//[[:space:]]/}" || "$raw_tools" == "[]" ]]; then
  exit 0
fi

action_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
actions_root="$(cd "$action_dir/.." && pwd)"
installer="$actions_root/_shared/install-release.sh"
runtime_root="${RUNNER_TEMP:-/tmp}/ci-workflows"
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

read_pinned_assignment() {
  local file="$1"
  local pattern="$2"
  awk -v pattern="$pattern" '
    $0 ~ pattern {
      sub(/^[^"'\'']*["'\'']/, "")
      sub(/["'\''].*$/, "")
      print
      exit
    }
  ' "$file"
}

read_pinned_js_constant() {
  read_pinned_assignment "$1" "^const[[:space:]]+$2[[:space:]]*="
}

version_ge_flag() {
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
    printf '0\n'
    return 0
  fi
  if ((10#$h1 != 10#$w1)); then
    if ((10#$h1 > 10#$w1)); then printf '1\n'; else printf '0\n'; fi
    return 0
  fi
  if ((10#$h2 != 10#$w2)); then
    if ((10#$h2 > 10#$w2)); then printf '1\n'; else printf '0\n'; fi
    return 0
  fi
  if ((10#$h3 >= 10#$w3)); then printf '1\n'; else printf '0\n'; fi
}

IFS= read -r semver_awk <<'EOF'
{ for (i = 1; i <= NF; i++) if ($i ~ /^v?[0-9]+\.[0-9]+/) { print $i; exit } }
EOF

tool_satisfies_floor() {
  local tool="$1" want="" have="" exact=0 probe_dir="${RUNNER_TEMP:-/tmp}" cleanup_probe=0 rc=1
  local binary="${tool/#gdtoolkit/gdlint}"
  if ! command -v "$binary" >/dev/null 2>&1; then return 1; fi
  if command -v mktemp >/dev/null 2>&1; then
    probe_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/tool-probe.XXXXXXXX")"
    cleanup_probe=1
  fi
  case "$tool" in
    shellcheck)
      want="0.10.0"
      have="$( (cd "$probe_dir" && shellcheck --version) 2>/dev/null | awk '/^version:[[:space:]]*/ { print $2; exit }' || true)"
      ;;
    shfmt)
      exact=1
      want="$(read_action_default "$actions_root/shfmt/action.yml" version)"
      have="$( (cd "$probe_dir" && shfmt --version) 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
      ;;
    ruff)
      want="$(read_action_default "$actions_root/ruff/action.yml" version)"
      have="$( (cd "$probe_dir" && ruff --version) 2>/dev/null | awk 'NR == 1 { print $2 }' || true)"
      ;;
    markdownlint-cli2)
      want="$(bash "$actions_root/markdownlint/version.sh" || true)"
      have="$( (cd "$probe_dir" && markdownlint-cli2 --help) 2>/dev/null | awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i ~ /^v?[0-9]+\.[0-9]+/) { print $i; exit } }' || true)"
      ;;
    pyright)
      want="$(read_action_default "$actions_root/pyright/action.yml" version)"
      have="$( (cd "$probe_dir" && pyright --version) 2>/dev/null | awk 'NR == 1 { print $NF }' || true)"
      ;;
    pytest)
      want="$pytest_version"
      have="$( (cd "$probe_dir" && pytest --version) 2>/dev/null | awk 'NR == 1 { print $2 }' || true)"
      ;;
    biome)
      want="$(read_pinned_js_constant "$actions_root/check-static-analysis/tools/biome.mjs" "PINNED_BIOME_VERSION")"
      have="$( (cd "$probe_dir" && biome --version) 2>/dev/null | awk 'NR == 1 { print $NF }' || true)"
      ;;
    ast-grep)
      want="$(read_pinned_js_constant "$actions_root/check-static-analysis/tools/ast-grep.mjs" "PINNED_AST_GREP_VERSION")"
      have="$( (cd "$probe_dir" && ast-grep --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    knip)
      want="$(read_pinned_js_constant "$actions_root/check-static-analysis/tools/knip.mjs" "PINNED_KNIP_VERSION")"
      have="$( (cd "$probe_dir" && knip --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    golangci-lint)
      want="$(read_action_default "$actions_root/install-golangci-lint/action.yml" version)"
      have="$( (cd "$probe_dir" && golangci-lint version --short) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    osv-scanner)
      want="$(jq -r '.version // empty' "$actions_root/../osv-scanner-pin.json" 2>/dev/null || true)"
      have="$( (cd "$probe_dir" && osv-scanner --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    hadolint)
      want="$(read_pinned_assignment "$actions_root/check-static-analysis/install-hadolint.sh" "^version=")"
      have="$( (cd "$probe_dir" && hadolint --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    actionlint)
      want="$(read_action_default "$actions_root/actionlint/action.yml" version)"
      have="$( (cd "$probe_dir" && actionlint -version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    zizmor)
      want="$(read_action_default "$actions_root/zizmor/action.yml" version)"
      have="$( (cd "$probe_dir" && zizmor --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    gitleaks)
      want="$(read_action_default "$actions_root/gitleaks/action.yml" version)"
      have="$( (cd "$probe_dir" && gitleaks version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    ty | yamllint | tombi | complexipy | gdtoolkit | sqruff | check-jsonschema | editorconfig-checker)
      case "$tool" in
        editorconfig-checker) want="$(read_action_default "$actions_root/$tool/action.yml" version)" ;;
        check-jsonschema) want="$(read_locked_version "$tool")" ;;
        sqruff) want="$(read_pinned_assignment "$actions_root/check-static-analysis/install-sqruff.sh" "^version=")" ;;
        *) want="$(pinned_uv_version "$tool")" ;;
      esac
      have="$( (cd "$probe_dir" && "$binary" --version) 2>/dev/null | awk "$semver_awk" || true)"
      ;;
    *)
      if ((cleanup_probe == 1)) && command -v rm >/dev/null 2>&1; then rm -rf -- "$probe_dir"; fi
      return 0
      ;;
  esac
  if [[ -n "$want" ]]; then
    if ((exact == 1)); then
      if [[ "${have#v}" == "${want#v}" ]]; then rc=0; fi
    else
      local ge_ok
      ge_ok="$(version_ge_flag "$have" "$want")"
      if [[ "$ge_ok" == "1" ]]; then rc=0; fi
    fi
  fi
  if ((cleanup_probe == 1)) && command -v rm >/dev/null 2>&1; then rm -rf -- "$probe_dir"; fi
  return "$rc"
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
  local version sha256 sha256_arm64 url url_arm64 archive_member="" version_cmd=""
  version="$(read_action_default "$action_file" version)"
  sha256="$(read_action_default "$action_file" sha256)"
  sha256_arm64="$(awk '/^[[:space:]]+SHA256_ARM64:[[:space:]]*/ { print $2; exit }' "$action_file")"
  if [[ -z "$version" || -z "$sha256" ]]; then return 1; fi
  case "$tool" in
    shfmt)
      url="https://github.com/mvdan/sh/releases/download/v${version}/shfmt_v${version}_linux_amd64"
      url_arm64="https://github.com/mvdan/sh/releases/download/v${version}/shfmt_v${version}_linux_arm64"
      ;;
    typos)
      url="https://github.com/crate-ci/typos/releases/download/v${version}/typos-v${version}-x86_64-unknown-linux-musl.tar.gz"
      url_arm64="https://github.com/crate-ci/typos/releases/download/v${version}/typos-v${version}-aarch64-unknown-linux-musl.tar.gz"
      archive_member="./typos"
      ;;
    shellcheck)
      url="https://github.com/koalaman/shellcheck/releases/download/v${version}/shellcheck-v${version}.linux.x86_64.tar.gz"
      url_arm64="https://github.com/koalaman/shellcheck/releases/download/v${version}/shellcheck-v${version}.linux.aarch64.tar.gz"
      archive_member="shellcheck-v${version}/shellcheck"
      ;;
    actionlint)
      url="https://github.com/kjanat/actionlint/releases/download/v${version}/actionlint_${version}_linux_amd64.tar.gz"
      url_arm64="https://github.com/kjanat/actionlint/releases/download/v${version}/actionlint_${version}_linux_arm64.tar.gz"
      archive_member="actionlint"
      ;;
    zizmor)
      url="https://github.com/zizmorcore/zizmor/releases/download/v${version}/zizmor-x86_64-unknown-linux-gnu.tar.gz"
      url_arm64="https://github.com/zizmorcore/zizmor/releases/download/v${version}/zizmor-aarch64-unknown-linux-gnu.tar.gz"
      archive_member="zizmor"
      ;;
    gitleaks)
      url="https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_linux_x64.tar.gz"
      url_arm64="https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_linux_arm64.tar.gz"
      archive_member="gitleaks"
      version_cmd="version"
      ;;
    editorconfig-checker)
      url="https://github.com/editorconfig-checker/editorconfig-checker/releases/download/v${version}/editorconfig-checker-linux-amd64.tar.gz"
      url_arm64="https://github.com/editorconfig-checker/editorconfig-checker/releases/download/v${version}/editorconfig-checker-linux-arm64.tar.gz"
      archive_member="editorconfig-checker"
      ;;
    *) return 1 ;;
  esac
  URL="$url" SHA256="$sha256" URL_ARM64="$url_arm64" SHA256_ARM64="$sha256_arm64" \
    BIN="$tool" ARCHIVE_MEMBER="$archive_member" VERSION_CMD="$version_cmd" \
    ASSET_CACHE_DIR="$cache_root/$tool" bash "$installer"
}

install_uv_tool() {
  local tool="$1" pkg="$2" version="$3"
  [[ -n "$version" ]] || return 1
  install -d -m 0755 -- "$bin_dir"
  local work
  work="$(mktemp -d "$runtime_root/install-${tool}.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' RETURN
  if command -v uv >/dev/null 2>&1; then
    (cd "$work" && UV_TOOL_BIN_DIR="$bin_dir" UV_TOOL_DIR="$runtime_root/uv-tools" uv tool install --quiet "${pkg}==${version}")
    append_github_path "$bin_dir"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    local venv_dir="$runtime_root/venv-${tool}-${version}"
    (cd "$work" && PYTHONSAFEPATH=1 python3 -I -m venv "$venv_dir" &&
      PYTHONSAFEPATH=1 "$venv_dir/bin/python" -I -m pip install --quiet --disable-pip-version-check "${pkg}==${version}")
    if [[ -x "$venv_dir/bin/$tool" ]]; then
      append_github_path "$venv_dir/bin"
      return 0
    fi
  fi
  return 1
}

read_locked_version() {
  local tool="$1"
  awk -F '==| ' -v tool="$tool" '$1 == tool { print $2; exit }' "$actions_root/$tool/requirements.txt"
}

install_locked_python_tool() {
  local tool="$1"
  local venv="$runtime_root/venv-$tool"
  local pinned=(--only-binary=:all: --require-hashes --requirement "$actions_root/$tool/requirements.txt")
  install -d -m 0755 -- "$bin_dir"
  cd "$runtime_root"
  if command -v uv >/dev/null 2>&1; then
    uv venv --quiet --clear --no-config --no-project --python '>=3.11' "$venv"
    uv pip install --quiet --no-config --python "$venv/bin/python" "${pinned[@]}"
  else
    python3 -I -m venv --clear "$venv"
    "$venv/bin/python" -I -m pip install --quiet --disable-pip-version-check "${pinned[@]}"
  fi
  ln -sfn -- "$venv/bin/$tool" "$bin_dir/$tool"
  append_github_path "$bin_dir"
}

pinned_uv_version() {
  local file="$1.mjs"
  if [[ "$1" == gdtoolkit ]]; then file="gdscript.mjs"; fi
  read_pinned_js_constant "$actions_root/check-static-analysis/tools/$file" "PINNED_${1^^}_VERSION"
}

install_zip_tool() {
  command -v apt-get >/dev/null 2>&1 && command -v dpkg-deb >/dev/null 2>&1 || return 1
  install -d -m 0755 -- "$bin_dir"
  local work
  work="$(mktemp -d "$runtime_root/install-zip.XXXXXXXX")"
  trap 'rm -rf -- "${work:-}"' RETURN
  (cd "$work" && apt-get download -qq zip && dpkg-deb -x zip_*.deb "$work/extract")
  [[ -x "$work/extract/usr/bin/zip" ]] || return 1
  install -m 0755 -- "$work/extract/usr/bin/zip" "$bin_dir/zip"
  append_github_path "$bin_dir"
}

install_npm_tool() {
  local tool="$1" action_name="$2" pkg="$3" version="${4:-}"
  if [[ -z "$version" ]]; then
    local action_file="$actions_root/$action_name/action.yml"
    version="$(read_action_default "$action_file" version)"
  fi
  [[ -n "$version" ]] || return 1
  local prefix="$runtime_root/npm-${tool}-${version}"
  local tool_bin="$prefix/node_modules/.bin"
  if [[ -x "$tool_bin/$tool" ]]; then
    append_github_path "$tool_bin"
    return 0
  fi
  command -v npm >/dev/null 2>&1 || return 1
  install -d -m 0755 -- "$prefix"
  (cd "$prefix" && npm install --no-save --no-audit --no-fund --ignore-scripts --prefix "$prefix" "${pkg}@${version}" >/dev/null)
  [[ -x "$tool_bin/$tool" ]] || return 1
  append_github_path "$tool_bin"
}

install_markdownlint_tool() {
  local version
  version="$(bash "$actions_root/markdownlint/version.sh")"
  install_npm_tool "markdownlint-cli2" "" "markdownlint-cli2" "$version"
}

install_pinned_npm_tool() {
  local tool="$1" pkg="$2" file="$3" constant="$4"
  local version
  version="$(read_pinned_js_constant "$actions_root/check-static-analysis/tools/$file" "$constant")"
  [[ -n "$version" ]] || return 1
  install_npm_tool "$tool" "" "$pkg" "$version"
}

install_golangci_tool() {
  local out_file
  install -d -m 0755 -- "$runtime_root"
  out_file="$(mktemp "$runtime_root/golangci-out.XXXXXXXX")"
  trap 'rm -f -- "${out_file:-}"' RETURN
  GITHUB_OUTPUT="$out_file" RUNNER_TEMP="${RUNNER_TEMP:-/tmp}" \
    bash "$actions_root/check-static-analysis/install-golangci.sh"
  append_github_path "$bin_dir"
}

install_hadolint_tool() {
  local path_file="${GITHUB_PATH:-$(mktemp "$runtime_root/hadolint-path.XXXXXXXX")}"
  RUNNER_TEMP="${RUNNER_TEMP:-/tmp}" GITHUB_PATH="$path_file" \
    bash "$actions_root/check-static-analysis/install-hadolint.sh"
}

install_osv_tool() {
  local binary
  install -d -m 0755 -- "$bin_dir"
  binary="$(RUNNER_TEMP="${RUNNER_TEMP:-/tmp}" bash "$actions_root/check-static-analysis/install-osv.sh")"
  [[ -x "$binary" ]] || return 1
  install -m 0755 -- "$binary" "$bin_dir/osv-scanner"
  append_github_path "$bin_dir"
}

ensure_optional_tool() {
  local tool="$1"
  shift
  set +e
  tool_satisfies_floor "$tool"
  local sat=$?
  set -e
  if ((sat == 0)); then return 0; fi
  set +e
  (
    set -euo pipefail
    "$@"
  )
  local rc=$?
  set -e
  if ((rc != 0)); then
    echo "Warning: failed to install optional check tool '${tool}'; continuing without it." >&2
    local sink_dir="${RUNNER_TEMP:-}"
    if [[ -n "$sink_dir" && -d "$sink_dir" && ! -L "$sink_dir" ]]; then
      local sink_file="${sink_dir}/check-tools-harness-problems.jsonl"
      if [[ ! -L "$sink_file" ]]; then
        printf '{"category":"silent-degradation","tool":"%s","silentFailure":true,"summary":"Optional check tool %s failed to install; continuing without it."}\n' \
          "$tool" "$tool" >>"$sink_file" 2>/dev/null || true
      fi
    fi
  fi
}

cleaned="${raw_tools//[\[\]\"\']/ }"
cleaned="${cleaned//,/ }"
declare -A seen=()
for tool in $cleaned; do
  if [[ -n "${seen[$tool]:-}" ]]; then continue; fi
  seen["$tool"]=1
  case "$tool" in
    shfmt | typos | shellcheck | actionlint | zizmor | gitleaks | editorconfig-checker)
      ensure_optional_tool "$tool" install_release_tool "$tool"
      ;;
    golangci-lint) ensure_optional_tool golangci-lint install_golangci_tool ;;
    hadolint) ensure_optional_tool hadolint install_hadolint_tool ;;
    osv-scanner) ensure_optional_tool osv-scanner install_osv_tool ;;
    ruff) ensure_optional_tool ruff install_uv_tool ruff ruff "$(read_action_default "$actions_root/ruff/action.yml" version)" ;;
    check-jsonschema) ensure_optional_tool "$tool" install_locked_python_tool "$tool" ;;
    pytest) ensure_optional_tool pytest install_uv_tool "pytest" "pytest" "$pytest_version" ;;
    ty | yamllint | tombi | complexipy) ensure_optional_tool "$tool" install_uv_tool "$tool" "$tool" "$(pinned_uv_version "$tool")" ;;
    gdtoolkit) ensure_optional_tool gdtoolkit install_uv_tool gdlint gdtoolkit "$(pinned_uv_version gdtoolkit)" ;;
    sqruff) ensure_optional_tool sqruff bash "$actions_root/check-static-analysis/install-sqruff.sh" ;;
    zip) ensure_optional_tool zip install_zip_tool ;;
    markdownlint-cli2) ensure_optional_tool markdownlint-cli2 install_markdownlint_tool ;;
    pyright) ensure_optional_tool pyright install_npm_tool "pyright" "pyright" "pyright" ;;
    biome) ensure_optional_tool biome install_pinned_npm_tool "biome" "@biomejs/biome" "biome.mjs" "PINNED_BIOME_VERSION" ;;
    ast-grep) ensure_optional_tool ast-grep install_pinned_npm_tool "ast-grep" "@ast-grep/cli" "ast-grep.mjs" "PINNED_AST_GREP_VERSION" ;;
    knip) ensure_optional_tool knip install_pinned_npm_tool "knip" "knip" "knip.mjs" "PINNED_KNIP_VERSION" ;;
    *) echo "Warning: ignoring unallowlisted check tool '${tool}'." >&2 ;;
  esac
done

if [[ -n "${GITHUB_ENV:-}" && -d "$runtime_root" ]]; then
  printf 'AUTOMATION_CHECK_TOOLS_DIR=%s\n' "$runtime_root" >>"$GITHUB_ENV"
fi
