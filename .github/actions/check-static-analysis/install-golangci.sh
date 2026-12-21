#!/usr/bin/env bash
set -euo pipefail

if command -v golangci-lint >/dev/null 2>&1; then
  exit 0
fi

version="2.16.0"
sha256="9bb2f6f4a1d527a30f4dbf185efcb6435e86578f3bef62eb0a476467ca15e758"
sha256_arm64="528fd13315d32c624407cbd1f8e0193cbb469c3911ff5c998fbc5a40091e1066"
arch="amd64"
if [[ "${RUNNER_ARCH:-}" == "ARM64" || "$(uname -m)" == "aarch64" || "$(uname -m)" == "arm64" ]]; then
  arch="arm64"
  sha256="$sha256_arm64"
fi
archive_name="golangci-lint-${version}-linux-${arch}.tar.gz"
member="golangci-lint-${version}-linux-${arch}/golangci-lint"
url="https://github.com/golangci/golangci-lint/releases/download/v${version}/${archive_name}"
runtime_root="${RUNNER_TEMP:?}/ci-workflows/golangci-lint"
destination="${runtime_root}/golangci-lint"
github_path="${GITHUB_PATH:?GITHUB_PATH is not set}"

if [[ -x "$destination" ]]; then
  echo "$runtime_root" >>"$github_path"
  exit 0
fi

work="$(mktemp -d "${RUNNER_TEMP}/golangci-lint.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$runtime_root"

curl -q --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 120 \
  --retry 8 --retry-all-errors --retry-max-time 300 \
  --output "$work/$archive_name" -- "$url"

printf '%s  %s\n' "$sha256" "$work/$archive_name" |
  sha256sum --check --strict -
tar -xzf "$work/$archive_name" -C "$work" -- "$member"
install -m 0755 -- "$work/$member" "$destination"
actual="$("$destination" version --short)"
[[ "$actual" == "$version" ]] || {
  echo "::error::Expected golangci-lint $version, got $actual." >&2
  exit 2
}
echo "$runtime_root" >>"$github_path"
