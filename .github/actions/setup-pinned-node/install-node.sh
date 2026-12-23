#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "::error::setup-pinned-node: $1"
  exit 1
}

file=${1:-}
if [[ -z $file ]]; then
  search_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  while [[ $search_dir != / ]]; do
    if [[ -r $search_dir/.node-version ]]; then
      file="$search_dir/.node-version"
      break
    fi
    search_dir=$(dirname "$search_dir")
  done
  [[ -n $file ]] || fail "usage: install-node.sh VERSION_FILE"
fi
[[ -r $file ]] || fail "cannot read $file"
version=$(tr -d '[:space:]' <"$file")
version=${version#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$file must pin an exact X.Y.Z version, not '$version'. Fix: write all three numbers in that file. A range, a major version or an alias such as lts/* is not a fix."
case "${RUNNER_OS:-}/${RUNNER_ARCH:-}" in
  Linux/X64)
    node_arch=x64
    ;;
  Linux/ARM64)
    node_arch=arm64
    ;;
  *)
    fail "supports Linux X64 and ARM64 runners only, not ${RUNNER_OS:-?}/${RUNNER_ARCH:-?}"
    ;;
esac

dir=${RUNNER_TOOL_CACHE:?}/node/$version/$node_arch
mkdir -p "$RUNNER_TOOL_CACHE"
exec {tool_cache_lock}<"$RUNNER_TOOL_CACHE"
flock "$tool_cache_lock"
if [[ -f $dir.complete && -x $dir/bin/node ]]; then
  echo "Found in cache @ $dir"
else
  name=node-v$version-linux-$node_arch.tar.gz
  base=${NODE_DIST_URL:-https://nodejs.org/dist}/v$version
  release_cache_dir=""
  if [[ -n ${RUNNER_TEMP:-} ]]; then
    release_cache_dir="${RUNNER_TEMP%/}/ci-workflows-release-cache/node/v$version"
  fi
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
  restored_from_cache=0
  if [[ -n $release_cache_dir &&
    -f $release_cache_dir/SHASUMS256.txt &&
    -f $release_cache_dir/SHASUMS256.txt.sig &&
    -f $release_cache_dir/$name ]]; then
    cp -- "$release_cache_dir/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
    cp -- "$release_cache_dir/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt.sig"
    cp -- "$release_cache_dir/$name" "$tmp/$name"
    if gpgv --keyring="$keyring" "$tmp/SHASUMS256.txt.sig" "$tmp/SHASUMS256.txt"; then
      want=$(awk -v n="$name" '$2 == n { print $1 }' "$tmp/SHASUMS256.txt")
      got=$(sha256sum "$tmp/$name" | cut -d' ' -f1)
      if [[ $want =~ ^[0-9a-f]{64}$ && $got == "$want" ]]; then
        restored_from_cache=1
        echo "Verified cached $name (sha256 $got) from $release_cache_dir"
      fi
    fi
    if ((restored_from_cache == 0)); then
      echo "::warning::setup-pinned-node: cached release in $release_cache_dir failed verification; downloading fresh copy"
      rm -f -- "$tmp/SHASUMS256.txt" "$tmp/SHASUMS256.txt.sig" "$tmp/$name"
    fi
  fi
  if ((restored_from_cache == 0)); then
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
    if [[ -n $release_cache_dir ]]; then
      mkdir -p "$release_cache_dir"
      cp -- "$tmp/SHASUMS256.txt" "$release_cache_dir/SHASUMS256.txt.tmp.$$"
      cp -- "$tmp/SHASUMS256.txt.sig" "$release_cache_dir/SHASUMS256.txt.sig.tmp.$$"
      cp -- "$tmp/$name" "$release_cache_dir/$name.tmp.$$"
      mv -f -- "$release_cache_dir/SHASUMS256.txt.tmp.$$" "$release_cache_dir/SHASUMS256.txt"
      mv -f -- "$release_cache_dir/SHASUMS256.txt.sig.tmp.$$" "$release_cache_dir/SHASUMS256.txt.sig"
      mv -f -- "$release_cache_dir/$name.tmp.$$" "$release_cache_dir/$name"
    fi
  fi
  rm -rf "$dir" "$dir.complete"
  mkdir -p "$dir"
  tar -xzf "$tmp/$name" -C "$dir" --strip-components=1
  touch "$dir.complete"
  echo "Installed $name (sha256 $got) @ $dir"
fi

[[ $("$dir/bin/node" --version) == "v$version" ]] || fail "$dir/bin/node does not report v$version"
echo "$dir/bin" >>"${GITHUB_PATH:?}"
