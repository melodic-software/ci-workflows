#!/usr/bin/env bash
set -euo pipefail

if command -v hadolint >/dev/null 2>&1; then
  exit 0
fi

version="2.16.1"
sha256="a61d39d96e6567f80066a978f37374116392ebae7024f1e09130eb1c96402244"
sha256_arm64="1456de767eff1cdd566a4a2f73d600f98d9f7af7e010212de98b40a02e02802e"
binary_name="hadolint-linux-x86_64"
if [[ "${RUNNER_ARCH:-}" == "ARM64" || "$(uname -m)" == "aarch64" || "$(uname -m)" == "arm64" ]]; then
  binary_name="hadolint-linux-arm64"
  sha256="$sha256_arm64"
fi
url="https://github.com/hadolint/hadolint/releases/download/v${version}/${binary_name}"
runtime_root="${RUNNER_TEMP:?}/ci-workflows/hadolint"
destination="${runtime_root}/hadolint"
github_path="${GITHUB_PATH:?GITHUB_PATH is not set}"

if [[ -x "$destination" ]]; then
  echo "$runtime_root" >>"$github_path"
  exit 0
fi

work="$(mktemp -d "${RUNNER_TEMP}/hadolint.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$runtime_root"

curl -q --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 120 \
  --retry 8 --retry-all-errors --retry-max-time 300 \
  --output "$work/$binary_name" -- "$url"

printf '%s  %s\n' "$sha256" "$work/$binary_name" |
  sha256sum --check --strict -
install -m 0755 -- "$work/$binary_name" "$destination"
actual="$("$destination" --version)"
[[ "$actual" == *"$version"* ]] || {
  echo "::error::Expected hadolint $version, got $actual." >&2
  exit 2
}
echo "$runtime_root" >>"$github_path"
