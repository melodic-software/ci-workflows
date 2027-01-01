#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

src="$tmp/gh-pr-artifact"
printf '#!/usr/bin/env bash\necho ok\n' >"$src"
sha="$(sha256sum "$src" | awk '{print $1}')"

EXT_REPO='github/gh-pr-artifact' \
  EXT_VERSION='0.5.1' \
  EXT_ASSET='linux-amd64' \
  EXT_SHA256="$sha" \
  EXT_SOURCE_BIN="$src" \
  GH_EXTENSIONS_DIR="$tmp/exts" \
  bash "$script_dir/install-gh-extension.sh"

[[ -x "$tmp/exts/gh-pr-artifact/gh-pr-artifact" ]]
grep -qxF 'owner: github' "$tmp/exts/gh-pr-artifact/manifest.yml"
grep -qxF 'tag: v0.5.1' "$tmp/exts/gh-pr-artifact/manifest.yml"
grep -qxF 'ispinned: true' "$tmp/exts/gh-pr-artifact/manifest.yml"

if EXT_REPO='github/gh-pr-artifact' \
  EXT_VERSION='0.5.1' \
  EXT_ASSET='linux-amd64' \
  EXT_SHA256='0000000000000000000000000000000000000000000000000000000000000000' \
  EXT_SOURCE_BIN="$src" \
  GH_EXTENSIONS_DIR="$tmp/exts-bad" \
  bash "$script_dir/install-gh-extension.sh" 2>/dev/null; then
  echo "expected checksum mismatch to fail" >&2
  exit 1
fi
[[ ! -e "$tmp/exts-bad/gh-pr-artifact/gh-pr-artifact" ]]

echo "install-gh-extension.test.sh: passed"
