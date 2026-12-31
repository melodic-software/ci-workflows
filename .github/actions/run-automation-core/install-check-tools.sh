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
lock_root="$action_dir/check-tools"
jsonschema_lock="$actions_root/check-jsonschema/requirements.txt"
locked_installer="$actions_root/_shared/install-locked.sh"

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

read_locked_version() {
  awk -F '==| ' -v pkg="$2" '$1 == pkg { print $2; exit }' "$1"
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
    markdownlint-cli2)
      want="$(bash "$actions_root/markdownlint/version.sh" || true)"
      have="$( (cd "$probe_dir" && markdownlint-cli2 --help) 2>/dev/null | awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i ~ /^v?[0-9]+\.[0-9]+/) { print $i; exit } }' || true)"
      ;;
    pyright)
      want="$(read_action_default "$actions_root/pyright/action.yml" version)"
      have="$( (cd "$probe_dir" && pyright --version) 2>/dev/null | awk 'NR == 1 { print $NF }' || true)"
      ;;
    pytest)
      want="$(read_locked_version "$lock_root/pytest/requirements.txt" pytest)"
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
    ruff | ty | yamllint | tombi | complexipy | gdtoolkit | sqruff | check-jsonschema | editorconfig-checker)
      case "$tool" in
        ruff | editorconfig-checker) want="$(read_action_default "$actions_root/$tool/action.yml" version)" ;;
        check-jsonschema) want="$(read_locked_version "$jsonschema_lock" check-jsonschema)" ;;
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

install_python_tool() {
  local requirements="$1" tool="$2"
  bash "$locked_installer" python "$requirements" "$runtime_root/venv-$tool" "$bin_dir" "${@:2}"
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
  local tool="$1"
  local lock_dir="${2:-$lock_root/$tool}"
  local prefix="$runtime_root/npm-$tool"
  bash "$locked_installer" npm "$lock_dir" "$prefix"
  [[ -x "$prefix/node_modules/.bin/$tool" ]] || return 1
  append_github_path "$prefix/node_modules/.bin"
}

install_markdownlint_tool() {
  local standards
  standards="$(bash "$actions_root/download-standards/checkout.sh")"
  install_npm_tool markdownlint-cli2 "$standards"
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
  if ((rc == 65)); then
    echo "::error::check tool '${tool}': a downloaded package does not match its committed hash, so the installation stops." >&2
    exit 1
  fi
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
    ruff | pytest | ty | yamllint | tombi | complexipy)
      ensure_optional_tool "$tool" install_python_tool "$lock_root/$tool/requirements.txt" "$tool"
      ;;
    check-jsonschema) ensure_optional_tool check-jsonschema install_python_tool "$jsonschema_lock" check-jsonschema ;;
    gdtoolkit) ensure_optional_tool gdtoolkit install_python_tool "$lock_root/gdtoolkit/requirements.txt" gdlint gdformat gdparse gdradon ;;
    sqruff) ensure_optional_tool sqruff bash "$actions_root/check-static-analysis/install-sqruff.sh" ;;
    zip) ensure_optional_tool zip install_zip_tool ;;
    markdownlint-cli2) ensure_optional_tool markdownlint-cli2 install_markdownlint_tool ;;
    pyright | biome | ast-grep | knip) ensure_optional_tool "$tool" install_npm_tool "$tool" ;;
    *) echo "Warning: ignoring unallowlisted check tool '${tool}'." >&2 ;;
  esac
done

if [[ -n "${GITHUB_ENV:-}" && -d "$runtime_root" ]]; then
  printf 'AUTOMATION_CHECK_TOOLS_DIR=%s\n' "$runtime_root" >>"$GITHUB_ENV"
fi
