#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error::setup-pinned-node: $1"
  exit 1
}

file=${1:?usage: install-node.sh VERSION_FILE}
[[ -r $file ]] || fail "cannot read $file"
version=$(tr -d '[:space:]' <"$file")
version=${version#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$file must pin an exact X.Y.Z version, not '$version'"
[[ ${RUNNER_OS:-}/${RUNNER_ARCH:-} == Linux/X64 ]] ||
  fail "supports Linux X64 runners only, not ${RUNNER_OS:-?}/${RUNNER_ARCH:-?}"

if [[ -z ${NODE_DIST_URL:-} ]]; then
  preinstalled_candidates=()
  if current=$(command -v node 2>/dev/null); then
    preinstalled_candidates+=("$current")
  fi
  preinstalled_candidates+=("/usr/local/bin/node")
  for candidate in "${preinstalled_candidates[@]}"; do
    [[ -x $candidate && $candidate != */mise/shims/* ]] || continue
    real_bin=$(readlink -f "$candidate" 2>/dev/null || true)
    [[ -n $real_bin && -x $real_bin && ${real_bin##*/} != mise ]] || continue
    if [[ -n ${GITHUB_WORKSPACE:-} ]]; then
      real_ws=$(readlink -f "$GITHUB_WORKSPACE" 2>/dev/null || printf '%s' "$GITHUB_WORKSPACE")
      real_ws=${real_ws%/}
      if [[ -n $real_ws && ($real_bin == "$real_ws" || $real_bin == "$real_ws"/*) ]]; then
        continue
      fi
    fi
    if [[ $(cd "${RUNNER_TEMP:-/tmp}" && "$real_bin" --version 2>/dev/null || true) == "v$version" ]]; then
      candidate_dir=$(dirname "$candidate")
      echo "Found preinstalled node (v$version) @ $candidate_dir"
      if [[ $candidate != "${current:-}" ]]; then
        echo "$candidate_dir" >>"${GITHUB_PATH:?}"
      fi
      exit 0
    fi
  done
fi

dir=${RUNNER_TOOL_CACHE:?}/node/$version/x64
if [[ -f $dir.complete && -x $dir/bin/node ]]; then
  echo "Found in cache @ $dir"
else
  name=node-v$version-linux-x64.tar.gz
  base=${NODE_DIST_URL:-https://nodejs.org/dist}/v$version
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  keyring=${NODE_RELEASE_KEYRING:-}
  if [[ -z $keyring ]]; then
    hex=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pubring.kbx.hex
    keyring=$tmp/pubring.kbx
    basenc --base16 -d "$hex" >"$keyring" || fail "cannot decode the release keyring $hex"
  fi
  fetch() {
    curl -fsSL --proto-redir '=https' --connect-timeout 10 --max-time 120 \
      --retry 8 --retry-all-errors --retry-max-time 300 -o "$tmp/$1" "$base/$1"
  }
  echo "Downloading $base/$name"
  fetch SHASUMS256.txt
  fetch SHASUMS256.txt.sig
  gpgv --keyring="$keyring" "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt" ||
    fail "SHASUMS256.txt.sig does not verify against $keyring"
  fetch "$name"
  want=$(awk -v n="$name" '$2 == n { print $1 }' "$tmp/SHASUMS256.txt")
  [[ $want =~ ^[0-9a-f]{64}$ ]] || fail "SHASUMS256.txt lists no checksum for $name"
  got=$(sha256sum "$tmp/$name" | cut -d' ' -f1)
  [[ $got == "$want" ]] || fail "$name has SHA-256 $got, SHASUMS256.txt says $want"
  rm -rf "$dir" "$dir.complete"
  mkdir -p "$dir"
  tar -xzf "$tmp/$name" -C "$dir" --strip-components=1
  touch "$dir.complete"
  echo "Installed $name (sha256 $got) @ $dir"
fi

[[ $("$dir/bin/node" --version) == "v$version" ]] || fail "$dir/bin/node does not report v$version"
echo "$dir/bin" >>"${GITHUB_PATH:?}"
