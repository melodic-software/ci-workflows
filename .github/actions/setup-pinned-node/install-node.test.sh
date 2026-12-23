#!/usr/bin/env bash
set -uo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/install-node.sh"

passed=0 failed=0
ok() {
  passed=$((passed + 1))
  echo "ok - $1"
}
bad() {
  failed=$((failed + 1))
  echo "not ok - $1: $2"
}
report() {
  echo "$passed passed, $failed failed"
  ((failed == 0))
}

T=$(mktemp -d)
trap 'gpgconf --homedir "$T/signer" --kill gpg-agent; gpgconf --homedir "$T/outsider" --kill gpg-agent; rm -rf "$T"' EXIT

gpg_in() {
  gpg --homedir "$1" --batch --quiet --pinentry-mode loopback --passphrase '' "${@:2}"
}

for home in signer outsider; do
  mkdir -m 700 "$T/$home"
  gpg_in "$T/$home" --quick-generate-key "$home <$home@example.invalid>" ed25519 sign never
done

fake_node() {
  mkdir -p "$1"
  printf '#!/bin/sh\necho %s\n' "$2" >"$1/node"
  chmod +x "$1/node"
}

cached_node() {
  fake_node "$1/node/24.21.0/$2/bin" v24.21.0
  touch "$1/node/24.21.0/$2.complete"
}

make_dist() {
  local dist=$1 sums=$2 home=${3:-$T/signer} arch=${4:-x64} version=${5:-24.21.0}
  local pkg=$T/pkg/node-v$version-linux-$arch
  local tarball=node-v$version-linux-$arch.tar.gz
  mkdir -p "$dist/v$version"
  fake_node "$pkg/bin" "v$version"
  tar -czf "$dist/v$version/$tarball" -C "$T/pkg" "node-v$version-linux-$arch"
  if [[ $sums == good ]]; then
    (cd "$dist/v$version" && sha256sum "$tarball" >SHASUMS256.txt)
  else
    printf '%s\n' "$sums" >"$dist/v$version/SHASUMS256.txt"
  fi
  gpg_in "$home" --detach-sign --output "$dist/v$version/SHASUMS256.txt.sig" "$dist/v$version/SHASUMS256.txt"
}

run() {
  local c=$1 pin=$2 dist=$3 os=${4:-Linux} arch=${5:-X64}
  mkdir -p "$T/$c"
  printf '%s\n' "$pin" >"$T/$c/.node-version"
  : >"$T/$c/path"
  out=$(cd "$T/$c" && env -i PATH="$PATH" RUNNER_OS="$os" RUNNER_ARCH="$arch" RUNNER_TOOL_CACHE="$T/cache-${CACHE:-$c}" \
    RUNNER_TEMP="${RELEASE_TEMP:-}" GITHUB_PATH="$T/$c/path" GITHUB_ACTION_PATH="${ACTION_PATH:-}" NODE_DIST_URL="file://$dist" \
    NODE_RELEASE_KEYRING="${KEYRING-$T/signer/pubring.kbx}" bash "${ENTRY:-$SCRIPT}" "$T/$c/.node-version" 2>&1)
  rc=$?
  path_line=$(cat "$T/$c/path")
}

run_ensure() {
  local c=$1
  local -a version_file=("${VERSION_FILE:-$T/ensure-mise/.node-version}")
  shift
  [[ -z ${ENTRY:-} ]] || version_file=()
  mkdir -p "$T/$c"
  : >"$T/$c/path"
  out=$(env -i RUNNER_OS=Linux RUNNER_ARCH=X64 GITHUB_PATH="$T/$c/path" "$@" \
    bash "${ENTRY:-$ENSURE}" "${version_file[@]}" 2>&1)
  rc=$?
  path_line=$(cat "$T/$c/path")
}

make_dist "$T/dist-good" good

CACHE=shared run install 24.21.0 "$T/dist-good"
want_bin="$T/cache-shared/node/24.21.0/x64/bin"
if [[ $rc -eq 0 && $path_line == "$want_bin" && -f $T/cache-shared/node/24.21.0/x64.complete &&
  $out == *"Good signature from \"signer <signer@example.invalid>\""* &&
  $("$want_bin/node" --version) == v24.21.0 ]]; then
  ok "a miss verifies the signature, installs the tarball into the tool cache and adds its bin to PATH"
else
  bad "a miss installs the checksummed tarball" "rc=$rc path=$path_line out=$out"
fi

CACHE=shared run hit 24.21.0 "$T/no-such-dist"
if [[ $rc -eq 0 && $path_line == "$want_bin" && $out == *"Found in cache @ $T/cache-shared/node/24.21.0/x64"* ]]; then
  ok "a tool-cache hit downloads nothing"
else
  bad "a tool-cache hit downloads nothing" "rc=$rc out=$out"
fi

CACHE=shared run vprefix v24.21.0 "$T/no-such-dist"
if [[ $rc -eq 0 && $path_line == "$want_bin" ]]; then
  ok "a leading v in the pin is accepted"
else
  bad "a leading v in the pin is accepted" "rc=$rc out=$out"
fi

refused() {
  [[ $rc -ne 0 && -z $path_line && ! -e $T/cache-$1/node && $out == *"SHASUMS256.txt.sig does not verify against"* ]]
}

make_dist "$T/dist-tampered" good
printf '%s  node-v24.21.0-linux-x64.tar.gz\n' "$(printf 'b%.0s' {1..64})" >>"$T/dist-tampered/v24.21.0/SHASUMS256.txt"
run tampered 24.21.0 "$T/dist-tampered"
if refused tampered && [[ $out == *'BAD signature from "signer'* ]]; then
  ok "a SHASUMS256.txt changed after signing is refused before anything is installed"
else
  bad "a SHASUMS256.txt changed after signing is refused" "rc=$rc path=$path_line out=$out"
fi

make_dist "$T/dist-outsider" good "$T/outsider"
run outsider 24.21.0 "$T/dist-outsider"
if refused outsider && [[ $out == *"No public key"* ]]; then
  ok "a signature from a key outside the keyring is refused before anything is installed"
else
  bad "a signature from a key outside the keyring is refused" "rc=$rc path=$path_line out=$out"
fi

KEYRING=$T/no-such-keyring run nokeyring 24.21.0 "$T/dist-good"
if refused nokeyring; then
  ok "a keyring that is not there is refused, not skipped"
else
  bad "a keyring that is not there is refused" "rc=$rc path=$path_line out=$out"
fi

mkdir -p "$T/actions/setup-pinned-node" "$T/actions/markdownlint"
cp "$SCRIPT" "$T/actions/setup-pinned-node/install-node.sh"
basenc --base16 -w 76 "$T/signer/pubring.kbx" >"$T/actions/setup-pinned-node/pubring.kbx.hex"
KEYRING='' ENTRY=$T/actions/markdownlint/../setup-pinned-node/install-node.sh ACTION_PATH=$T/actions/markdownlint \
  run sibling 24.21.0 "$T/dist-good"
if [[ $rc -eq 0 && $path_line == "$T/cache-sibling/node/24.21.0/x64/bin" && $out == *"Good signature"* ]]; then
  ok "run from a sibling action, the script finds the keyring beside itself"
else
  bad "run from a sibling action, the script finds the keyring beside itself" "rc=$rc path=$path_line out=$out"
fi

expected_pubring_sha256=610b8d249da3d5733f5a128def2dd0294dbbf5b5713e6ca2529db8db419dee00
decoded=$(basenc --base16 -d "${SCRIPT%/*}/pubring.kbx.hex" | sha256sum | cut -d' ' -f1)
if [[ $decoded == "$expected_pubring_sha256" ]]; then
  ok "the committed keyring decodes to the pinned Node.js release keyring sha256"
else
  bad "the committed keyring decodes to the pinned sha256" "expected=$expected_pubring_sha256 decoded=$decoded"
fi

make_dist "$T/dist-bad" "$(printf '0%.0s' {1..64})  node-v24.21.0-linux-x64.tar.gz"
run mismatch 24.21.0 "$T/dist-bad"
if [[ $rc -ne 0 && -z $path_line && ! -e $T/cache-mismatch/node/24.21.0/x64.complete &&
  $out == *"SHASUMS256.txt says 0000"* ]]; then
  ok "a checksum mismatch fails before anything is installed or put on PATH"
else
  bad "a checksum mismatch fails" "rc=$rc path=$path_line out=$out"
fi

make_dist "$T/dist-missing" "$(printf 'a%.0s' {1..64})  node-v24.21.0-linux-arm64.tar.gz"
run missing 24.21.0 "$T/dist-missing"
if [[ $rc -ne 0 && -z $path_line && $out == *"lists no checksum for node-v24.21.0-linux-x64.tar.gz"* ]]; then
  ok "a SHASUMS256.txt without the tarball's line fails"
else
  bad "a SHASUMS256.txt without the tarball's line fails" "rc=$rc out=$out"
fi

run major 24 "$T/dist-good"
if [[ $rc -ne 0 && -z $path_line && $out == *"must pin an exact X.Y.Z version, not '24'"* ]]; then
  ok "a major-only pin is refused"
else
  bad "a major-only pin is refused" "rc=$rc out=$out"
fi

mkdir -p "$T/one-tar"
cat >"$T/one-tar/tar" <<TAR
#!/bin/sh
mkdir "$T/one-tar/busy" || exit 2
sleep 2
"$(type -P tar)" "\$@"
rc=\$?
rmdir "$T/one-tar/busy"
exit \$rc
TAR
chmod +x "$T/one-tar/tar"
concurrent_install() {
  PATH="$T/one-tar:$PATH" CACHE=concurrent run "$1" 24.21.0 "$T/dist-good"
  printf '%s\n' "$out" >"$T/$1/out"
  return "$rc"
}
concurrent_install concurrent-a &
first=$!
concurrent_install concurrent-b &
second=$!
wait "$first"
first_rc=$?
wait "$second"
second_rc=$?
installed=$(cat "$T/concurrent-a/out" "$T/concurrent-b/out" | grep -c '^Installed node-v24.21.0')
if [[ $first_rc -eq 0 && $second_rc -eq 0 && $installed -eq 1 &&
  -s $T/concurrent-a/path && $(<"$T/concurrent-a/path") == "$(<"$T/concurrent-b/path")" ]]; then
  ok "two installs into one empty cache extract once and both succeed"
else
  bad "two installs into one empty cache both succeed" \
    "rc=$first_rc,$second_rc installed=$installed a=$(<"$T/concurrent-a/out") b=$(<"$T/concurrent-b/out")"
fi

run windows 24.21.0 "$T/dist-good" Windows
if [[ $rc -ne 0 && -z $path_line && $out == *"Linux X64 and ARM64 runners only, not Windows/X64"* ]]; then
  ok "a non-Linux runner is refused"
else
  bad "a non-Linux runner is refused" "rc=$rc out=$out"
fi

run arm32 24.21.0 "$T/dist-good" Linux ARM
if [[ $rc -ne 0 && -z $path_line && $out == *"Linux X64 and ARM64 runners only, not Linux/ARM"* ]]; then
  ok "an unsupported Linux architecture is refused"
else
  bad "an unsupported Linux architecture is refused" "rc=$rc out=$out"
fi

make_dist "$T/dist-arm64" good "$T/signer" arm64
CACHE=shared-arm64 run install-arm64 24.21.0 "$T/dist-arm64" Linux ARM64
want_arm64_bin="$T/cache-shared-arm64/node/24.21.0/arm64/bin"
if [[ $rc -eq 0 && $path_line == "$want_arm64_bin" && -f $T/cache-shared-arm64/node/24.21.0/arm64.complete &&
  $out == *"Good signature from \"signer <signer@example.invalid>\""* &&
  $out == *"Installed node-v24.21.0-linux-arm64.tar.gz"* &&
  $("$want_arm64_bin/node" --version) == v24.21.0 ]]; then
  ok "Linux ARM64 miss verifies signature and installs linux-arm64 tarball into arm64 tool cache"
else
  bad "Linux ARM64 miss installs linux-arm64 tarball" "rc=$rc path=$path_line out=$out"
fi

CACHE=shared-arm64 run hit-arm64 24.21.0 "$T/no-such-dist" Linux ARM64
if [[ $rc -eq 0 && $path_line == "$want_arm64_bin" && $out == *"Found in cache @ $T/cache-shared-arm64/node/24.21.0/arm64"* ]]; then
  ok "Linux ARM64 tool-cache hit downloads nothing"
else
  bad "Linux ARM64 tool-cache hit downloads nothing" "rc=$rc out=$out"
fi

ENSURE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ensure-node.sh"
if [[ -x $ENSURE ]]; then
  ok "ensure-node.sh is executable"
else
  bad "ensure-node.sh is executable" "missing +x on $ENSURE"
fi

mkdir -p "$T/ensure-mise/bin"
for tool in bash sh dirname tr readlink; do
  ln -s "$(command -v "$tool")" "$T/ensure-mise/bin/$tool"
done
fake_node "$T/ensure-mise/home/.local/share/mise/shims" v24.99.0
want_mise_bin="$T/ensure-mise/home/.local/share/mise/installs/node/24.22.0/bin"
fake_node "$want_mise_bin" v24.22.0
printf '24.21.0\n' >"$T/ensure-mise/.node-version"
run_ensure ensure-mise PATH="$T/ensure-mise/home/.local/share/mise/shims:$T/ensure-mise/bin" \
  HOME="$T/ensure-mise/home" RUNNER_TOOL_CACHE="$T/cache-empty" RUNNER_TEMP="$T"
if [[ $rc -eq 0 && $path_line == "$want_mise_bin" && $out == *"Using preinstalled node (v24.22.0)"* ]]; then
  ok "ensure-node ignores mise/shims and exports immutable mise/installs bin onto GITHUB_PATH"
else
  bad "ensure-node ignores mise/shims and exports immutable mise/installs bin" "rc=$rc path=$path_line out=$out"
fi

mkdir -p "$T/ensure-ws/cache/node/24.21.0/x64/bin"
fake_node "$T/ensure-ws/workspace/bin" v24.99.0
ln -s "$T/ensure-ws/workspace/bin/node" "$T/ensure-ws/cache/node/24.21.0/x64/bin/node"
touch "$T/ensure-ws/cache/node/24.21.0/x64.complete"
want_ws_fallback="$T/ensure-ws/home/.local/share/mise/installs/node/24.22.0/bin"
fake_node "$want_ws_fallback" v24.22.0
run_ensure ensure-ws PATH="$T/ensure-mise/bin" \
  HOME="$T/ensure-ws/home" RUNNER_TOOL_CACHE="$T/ensure-ws/cache" GITHUB_WORKSPACE="$T/ensure-ws/workspace" RUNNER_TEMP="$T"
if [[ $rc -eq 0 && $path_line == "$want_ws_fallback" && $out == *"Using preinstalled node (v24.22.0)"* ]]; then
  ok "ensure-node rejects binaries resolving inside GITHUB_WORKSPACE"
else
  bad "ensure-node rejects workspace binaries" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/ensure-old/bin" v20.19.0
cached_node "$T/ensure-old/cache" x64
run_ensure ensure-old PATH="$T/ensure-old/bin:$T/ensure-mise/bin" \
  HOME="$T/ensure-old/empty" RUNNER_TOOL_CACHE="$T/ensure-old/cache"
if [[ $rc -eq 0 && $path_line == "$T/ensure-old/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node rejects preinstalled node < 24.0 and selects tool-cache node"
else
  bad "ensure-node rejects node < 24.0" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/ensure-node22/bin" v22.14.0
run_ensure ensure-node22 PATH="$T/ensure-node22/bin:$T/ensure-mise/bin" \
  HOME="$T/ensure-old/empty" RUNNER_TOOL_CACHE="$T/ensure-old/cache"
if [[ $rc -eq 0 && $path_line == "$T/ensure-old/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node rejects preinstalled node 22 without native TS type-stripping parity"
else
  bad "ensure-node rejects preinstalled node 22" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/preinstalled-path/bin" v26.14.0
run_ensure preinstalled-path PATH="$T/preinstalled-path/bin:$T/ensure-mise/bin" \
  RUNNER_TOOL_CACHE="$T/cache-empty" RUNNER_TEMP="$T"
if [[ $rc -eq 0 && -z $path_line && $out == "Using preinstalled node (v26.14.0) @ $T/preinstalled-path/bin" ]]; then
  ok "ensure-node reuses supported preinstalled node on PATH without downloading"
else
  bad "ensure-node reuses supported preinstalled node on PATH" "rc=$rc path=$path_line out=$out"
fi

run_on_path() {
  fake_node "$T/$1/bin" "$2"
  run_ensure "$1" PATH="$T/$1/bin:$T/ensure-mise/bin" HOME="$T/ensure-old/empty" \
    RUNNER_TOOL_CACHE="$T/ensure-old/cache"
}

for version in v24.21.0 v24.21.1 v24.22.0 v25.0.0 v26.0.0 v24.21.0+build.1 v24.100.0; do
  run_on_path "floor-accepts-$version" "$version"
  if [[ $rc -eq 0 && -z $path_line && $out == "Using preinstalled node ($version) @ $T/floor-accepts-$version/bin" ]]; then
    ok "ensure-node accepts $version on PATH when v24.21.0 is pinned"
  else
    bad "ensure-node accepts $version on PATH" "rc=$rc path=$path_line out=$out"
  fi
done

for version in v24.20.9 v24.9.99 v24.21.0-rc.1 v24.21.0-nightly+1 v23.99.0; do
  run_on_path "floor-refuses-$version" "$version"
  if [[ $rc -eq 0 && $path_line == "$T/ensure-old/cache/node/24.21.0/x64/bin" &&
    $out == "Skipping preinstalled node ($version) @ $T/floor-refuses-$version/bin/node: below the required v24.21.0"$'\n'"Using preinstalled node (v24.21.0)"* ]]; then
    ok "ensure-node refuses $version on PATH and uses the pinned v24.21.0"
  else
    bad "ensure-node refuses $version on PATH" "rc=$rc path=$path_line out=$out"
  fi
done

stale_installs="$T/floor-mise/home/.local/share/mise/installs/node"
fake_node "$stale_installs/24.14.0/bin" v24.14.0
ln -s 24.14.0 "$stale_installs/24"
mkdir -p "$T/install-tools"
for tool in awk bash basenc cp curl cut dirname flock gpgv gzip mkdir mktemp readlink rm sha256sum sort tar touch tr; do
  ln -s "$(type -P "$tool")" "$T/install-tools/$tool"
done
make_dist "$T/dist-floor" good "$T/signer" x64 99.0.0
printf '99.0.0\n' >"$T/floor-mise/.node-version"
VERSION_FILE=$T/floor-mise/.node-version run_ensure floor-mise PATH="$T/install-tools" \
  HOME="$T/floor-mise/home" RUNNER_TOOL_CACHE="$T/floor-mise/cache" \
  NODE_DIST_URL="file://$T/dist-floor" NODE_RELEASE_KEYRING="$T/signer/pubring.kbx"
skipped="Skipping preinstalled node (v24.14.0) @ $stale_installs/24.14.0/bin/node: below the required v99.0.0"
if [[ $rc -eq 0 && $path_line == "$T/floor-mise/cache/node/99.0.0/x64/bin" &&
  $(grep -cF "$skipped" <<<"$out") == 1 && $out == *"Installed node-v99.0.0-linux-x64.tar.gz"* ]]; then
  ok "a stale node in the mise folder is refused once, and the pinned version is installed"
else
  bad "a stale node in the mise folder leads to installation" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/floor-unreadable/bin" v24.0.0
VERSION_FILE=$T/no-such-version run_ensure floor-unreadable \
  PATH="$T/floor-unreadable/bin:$T/ensure-mise/bin"
if [[ $rc -eq 0 && -z $path_line && $out == "Using preinstalled node (v24.0.0) @ $T/floor-unreadable/bin" ]]; then
  ok "without a readable version file, ensure-node accepts major 24"
else
  bad "without a readable version file, ensure-node accepts major 24" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/floor-unreadable-old/bin" v23.9.0
VERSION_FILE=$T/no-such-version run_ensure floor-unreadable-old HOME="$T/ensure-old/empty" \
  PATH="$T/floor-unreadable-old/bin:$T/ensure-mise/bin"
if [[ $out == "Skipping preinstalled node (v23.9.0) @ $T/floor-unreadable-old/bin/node: below the required v24"* ]]; then
  ok "without a readable version file, ensure-node still refuses major 23"
else
  bad "without a readable version file, ensure-node still refuses major 23" "rc=$rc path=$path_line out=$out"
fi

mkdir -p "$T/dynamic-root/.github/actions/setup-pinned-node"
printf '24.21.0\n' >"$T/dynamic-root/.node-version"
cp "$ENSURE" "$T/dynamic-root/.github/actions/setup-pinned-node/ensure-node.sh"
cached_node "$T/dynamic-root/cache" x64
ENTRY=$T/dynamic-root/.github/actions/setup-pinned-node/ensure-node.sh \
  run_ensure dynamic-root PATH="$T/ensure-mise/bin" \
  HOME="$T/dynamic-root/empty" RUNNER_TOOL_CACHE="$T/dynamic-root/cache"
if [[ $rc -eq 0 && $path_line == "$T/dynamic-root/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node locates ancestor .node-version dynamically without an explicit path argument"
else
  bad "ensure-node locates ancestor .node-version dynamically" "rc=$rc path=$path_line out=$out"
fi

run_action() {
  local c=$1
  shift
  mkdir -p "$T/$c"
  : >"$T/$c/path"
  out=$(env -i PATH="$PATH" RUNNER_OS=Linux RUNNER_ARCH=X64 RUNNER_TEMP="$T/$c" \
    RUNNER_TOOL_CACHE="$T/dynamic-root/cache" GITHUB_PATH="$T/$c/path" "$@" \
    bash "$T/dynamic-root/.github/actions/setup-pinned-node/run.sh" 2>&1)
  rc=$?
  path_line=$(cat "$T/$c/path")
}

cp "${SCRIPT%/*}/run.sh" "$SCRIPT" "$T/dynamic-root/.github/actions/setup-pinned-node/"
run_action action-default NODE_VERSION= VERSION_FILE=
if [[ $rc -eq 0 && $path_line == "$T/dynamic-root/cache/node/24.21.0/x64/bin" ]]; then
  ok "with no input, the action sets up the version in its own repository's .node-version"
else
  bad "with no input, the action reads its own .node-version" "rc=$rc path=$path_line out=$out"
fi

mkdir -p "$T/caller"
printf '24.99.0\n' >"$T/caller/.node-version"
run_action action-version NODE_VERSION=24.21.0 VERSION_FILE="$T/caller/.node-version"
if [[ $rc -eq 0 && $path_line == "$T/dynamic-root/cache/node/24.21.0/x64/bin" ]]; then
  ok "an explicit node-version wins over node-version-file"
else
  bad "an explicit node-version wins over node-version-file" "rc=$rc path=$path_line out=$out"
fi

fake_node "$T/inexact/bin" v24.99.0
for allow in false true; do
  for version in 24 24.x 'lts/*'; do
    run_action action-range NODE_VERSION="$version" VERSION_FILE= ALLOW_PREINSTALLED="$allow" \
      PATH="$T/inexact/bin:$PATH"
    if [[ $rc -ne 0 && -z $path_line &&
      $out == "::error::setup-pinned-node: the node-version input must be an exact X.Y.Z version, not '$version'. Fix:"* ]]; then
      ok "node-version '$version' is refused by name with allow-preinstalled $allow"
    else
      bad "node-version '$version' is refused with allow-preinstalled $allow" "rc=$rc path=$path_line out=$out"
    fi
  done
done

for version in 26 ''; do
  printf '%s\n' "$version" >"$T/inexact/.node-version"
  run_action action-file NODE_VERSION= VERSION_FILE="$T/inexact/.node-version" ALLOW_PREINSTALLED=true \
    PATH="$T/inexact/bin:$PATH"
  if [[ $rc -ne 0 && -z $path_line &&
    $out == "::error::setup-pinned-node: $T/inexact/.node-version must pin an exact X.Y.Z version, not '$version'. Fix:"* ]]; then
    ok "a version file holding '$version' is refused, not lowered to major 24"
  else
    bad "a version file holding '$version' is refused" "rc=$rc path=$path_line out=$out"
  fi
done

mkdir -p "$T/rc-temp"
RELEASE_TEMP=$T/rc-temp run rc-populate 24.21.0 "$T/dist-good"
rc_node_dir="$T/rc-temp/ci-workflows-release-cache/node/v24.21.0"
if [[ $rc -eq 0 && -f "$rc_node_dir/SHASUMS256.txt" && -f "$rc_node_dir/SHASUMS256.txt.sig" &&
  -f "$rc_node_dir/node-v24.21.0-linux-x64.tar.gz" ]]; then
  ok "install-node populates RUNNER_TEMP/ci-workflows-release-cache/node with verified tarball, SHASUMS256.txt, and .sig"
else
  bad "install-node populates release-cache/node" "rc=$rc out=$out"
fi

RELEASE_TEMP=$T/rc-temp run rc-hit 24.21.0 "$T/no-such-dist"
if [[ $rc -eq 0 && $path_line == "$T/cache-rc-hit/node/24.21.0/x64/bin" &&
  $out == *"Good signature from \"signer <signer@example.invalid>\""* &&
  $out == *"Verified cached node-v24.21.0-linux-x64.tar.gz"* ]]; then
  ok "install-node re-verifies gpgv + sha256sum on release-cache hit without network download"
else
  bad "install-node re-verifies release-cache hit" "rc=$rc path=$path_line out=$out"
fi

mkdir -p "$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0"
cp "$rc_node_dir"/* "$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0/"
printf 'corrupted' >>"$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0/node-v24.21.0-linux-x64.tar.gz"
RELEASE_TEMP=$T/rc-temp-tamper run rc-tamper 24.21.0 "$T/dist-bad"
if [[ $rc -ne 0 && -z $path_line && ! -e "$T/cache-rc-tamper/node/24.21.0/x64.complete" &&
  $out == *"failed verification"* ]]; then
  ok "install-node refuses a tampered cached tarball in release-cache before extracting"
else
  bad "install-node refuses tampered cached tarball" "rc=$rc path=$path_line out=$out"
fi

RELEASE_TEMP=$T/rc-temp-tamper run rc-recover 24.21.0 "$T/dist-good"
if [[ $rc -eq 0 && $path_line == "$T/cache-rc-recover/node/24.21.0/x64/bin" &&
  $out == *"failed verification; downloading fresh copy"* &&
  $out == *"Installed node-v24.21.0-linux-x64.tar.gz"* ]]; then
  ok "install-node recovers from corrupt release-cache by downloading and re-verifying a fresh copy"
else
  bad "install-node recovers from corrupt release-cache" "rc=$rc out=$out"
fi

cached_node "$T/ensure-arm64/cache" arm64
run_ensure ensure-arm64 PATH="$T/ensure-mise/bin" \
  HOME="$T/ensure-arm64/empty" RUNNER_ARCH=ARM64 RUNNER_TOOL_CACHE="$T/ensure-arm64/cache"
if [[ $rc -eq 0 && $path_line == "$T/ensure-arm64/cache/node/24.21.0/arm64/bin" ]]; then
  ok "ensure-node selects arm64 tool-cache node on Linux ARM64"
else
  bad "ensure-node selects arm64 tool-cache node on Linux ARM64" "rc=$rc path=$path_line out=$out"
fi

report
