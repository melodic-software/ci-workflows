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

make_dist() {
  local dist=$1 sums=$2 home=${3:-$T/signer} arch=${4:-x64}
  local pkg=$T/pkg/node-v24.21.0-linux-$arch
  local tarball=node-v24.21.0-linux-$arch.tar.gz
  mkdir -p "$pkg/bin" "$dist/v24.21.0"
  printf '#!/bin/sh\necho v24.21.0\n' >"$pkg/bin/node"
  chmod +x "$pkg/bin/node"
  tar -czf "$dist/v24.21.0/$tarball" -C "$T/pkg" "node-v24.21.0-linux-$arch"
  if [[ $sums == good ]]; then
    (cd "$dist/v24.21.0" && sha256sum "$tarball" >SHASUMS256.txt)
  else
    printf '%s\n' "$sums" >"$dist/v24.21.0/SHASUMS256.txt"
  fi
  gpg_in "$home" --detach-sign --output "$dist/v24.21.0/SHASUMS256.txt.sig" "$dist/v24.21.0/SHASUMS256.txt"
}

run() {
  local c=$1 pin=$2 dist=$3 os=${4:-Linux} arch=${5:-X64}
  mkdir -p "$T/$c"
  printf '%s\n' "$pin" >"$T/$c/.node-version"
  : >"$T/$c/path"
  out=$(cd "$T/$c" && env -i PATH="$PATH" RUNNER_OS="$os" RUNNER_ARCH="$arch" RUNNER_TOOL_CACHE="$T/cache-${CACHE:-$c}" \
    GITHUB_PATH="$T/$c/path" GITHUB_ACTION_PATH="${ACTION_PATH:-}" NODE_DIST_URL="file://$dist" \
    NODE_RELEASE_KEYRING="${KEYRING-$T/signer/pubring.kbx}" bash "${ENTRY:-$SCRIPT}" "$T/$c/.node-version" 2>&1)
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

mkdir -p "$T/ensure-mise/home/.local/share/mise/shims" \
  "$T/ensure-mise/home/.local/share/mise/installs/node/24.14.0/bin" \
  "$T/ensure-mise/bin"
for tool in bash sh dirname tr readlink; do
  ln -s "$(command -v "$tool")" "$T/ensure-mise/bin/$tool"
done
printf '#!/bin/sh\necho v24.99.0\n' >"$T/ensure-mise/home/.local/share/mise/shims/node"
chmod +x "$T/ensure-mise/home/.local/share/mise/shims/node"
printf '#!/bin/sh\necho v24.14.0\n' >"$T/ensure-mise/home/.local/share/mise/installs/node/24.14.0/bin/node"
chmod +x "$T/ensure-mise/home/.local/share/mise/installs/node/24.14.0/bin/node"
: >"$T/ensure-mise/path"
printf '24.21.0\n' >"$T/ensure-mise/.node-version"
out=$(env -i PATH="$T/ensure-mise/home/.local/share/mise/shims:$T/ensure-mise/bin" HOME="$T/ensure-mise/home" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/cache-empty" GITHUB_PATH="$T/ensure-mise/path" RUNNER_TEMP="$T" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
want_mise_bin="$T/ensure-mise/home/.local/share/mise/installs/node/24.14.0/bin"
if [[ $rc -eq 0 && $(cat "$T/ensure-mise/path") == "$want_mise_bin" && $out == *"Using preinstalled node (v24.14.0)"* ]]; then
  ok "ensure-node ignores mise/shims and exports immutable mise/installs bin onto GITHUB_PATH"
else
  bad "ensure-node ignores mise/shims and exports immutable mise/installs bin" "rc=$rc path=$(cat "$T/ensure-mise/path") out=$out"
fi

mkdir -p "$T/ensure-ws/workspace/bin" \
  "$T/ensure-ws/home/.local/share/mise/installs/node/24.14.0/bin" \
  "$T/ensure-ws/cache/node/24.21.0/x64/bin"
printf '#!/bin/sh\necho v24.99.0\n' >"$T/ensure-ws/workspace/bin/node"
chmod +x "$T/ensure-ws/workspace/bin/node"
ln -s "$T/ensure-ws/workspace/bin/node" "$T/ensure-ws/cache/node/24.21.0/x64/bin/node"
touch "$T/ensure-ws/cache/node/24.21.0/x64.complete"
printf '#!/bin/sh\necho v24.14.0\n' >"$T/ensure-ws/home/.local/share/mise/installs/node/24.14.0/bin/node"
chmod +x "$T/ensure-ws/home/.local/share/mise/installs/node/24.14.0/bin/node"
: >"$T/ensure-ws/path"
out=$(env -i PATH="$T/ensure-mise/bin" HOME="$T/ensure-ws/home" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/ensure-ws/cache" GITHUB_WORKSPACE="$T/ensure-ws/workspace" \
  GITHUB_PATH="$T/ensure-ws/path" RUNNER_TEMP="$T" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
want_ws_fallback="$T/ensure-ws/home/.local/share/mise/installs/node/24.14.0/bin"
if [[ $rc -eq 0 && $(cat "$T/ensure-ws/path") == "$want_ws_fallback" && $out == *"Using preinstalled node (v24.14.0)"* ]]; then
  ok "ensure-node rejects binaries resolving inside GITHUB_WORKSPACE"
else
  bad "ensure-node rejects workspace binaries" "rc=$rc path=$(cat "$T/ensure-ws/path") out=$out"
fi

mkdir -p "$T/ensure-old/bin" "$T/ensure-old/cache/node/24.21.0/x64/bin"
printf '#!/bin/sh\necho v20.19.0\n' >"$T/ensure-old/bin/node"
chmod +x "$T/ensure-old/bin/node"
printf '#!/bin/sh\necho v24.21.0\n' >"$T/ensure-old/cache/node/24.21.0/x64/bin/node"
chmod +x "$T/ensure-old/cache/node/24.21.0/x64/bin/node"
touch "$T/ensure-old/cache/node/24.21.0/x64.complete"
: >"$T/ensure-old/path"
out=$(env -i PATH="$T/ensure-old/bin:$T/ensure-mise/bin" HOME="$T/ensure-old/empty" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/ensure-old/cache" GITHUB_PATH="$T/ensure-old/path" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/ensure-old/path") == "$T/ensure-old/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node rejects preinstalled node < 24.0 and selects tool-cache node"
else
  bad "ensure-node rejects node < 24.0" "rc=$rc path=$(cat "$T/ensure-old/path") out=$out"
fi

mkdir -p "$T/ensure-node22/bin"
printf '#!/bin/sh\necho v22.14.0\n' >"$T/ensure-node22/bin/node"
chmod +x "$T/ensure-node22/bin/node"
: >"$T/ensure-node22/path"
out=$(env -i PATH="$T/ensure-node22/bin:$T/ensure-mise/bin" HOME="$T/ensure-old/empty" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/ensure-old/cache" GITHUB_PATH="$T/ensure-node22/path" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/ensure-node22/path") == "$T/ensure-old/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node rejects preinstalled node 22 without native TS type-stripping parity"
else
  bad "ensure-node rejects preinstalled node 22" "rc=$rc path=$(cat "$T/ensure-node22/path") out=$out"
fi

mkdir -p "$T/preinstalled-path/bin"
printf '#!/bin/sh\necho v26.14.0\n' >"$T/preinstalled-path/bin/node"
chmod +x "$T/preinstalled-path/bin/node"
: >"$T/preinstalled-path/path"
out=$(env -i PATH="$T/preinstalled-path/bin:$T/ensure-mise/bin" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/cache-empty" GITHUB_PATH="$T/preinstalled-path/path" RUNNER_TEMP="$T" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && -z $(cat "$T/preinstalled-path/path") ]]; then
  ok "ensure-node reuses supported preinstalled node on PATH without downloading"
else
  bad "ensure-node reuses supported preinstalled node on PATH" "rc=$rc path=$(cat "$T/preinstalled-path/path") out=$out"
fi

mkdir -p "$T/dynamic-root/.github/actions/setup-pinned-node" "$T/dynamic-root/cache/node/24.21.0/x64/bin"
printf '24.21.0\n' >"$T/dynamic-root/.node-version"
cp "$ENSURE" "$T/dynamic-root/.github/actions/setup-pinned-node/ensure-node.sh"
printf '#!/bin/sh\necho v24.21.0\n' >"$T/dynamic-root/cache/node/24.21.0/x64/bin/node"
chmod +x "$T/dynamic-root/cache/node/24.21.0/x64/bin/node"
touch "$T/dynamic-root/cache/node/24.21.0/x64.complete"
: >"$T/dynamic-root/path"
out=$(env -i PATH="$T/ensure-mise/bin" HOME="$T/dynamic-root/empty" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/dynamic-root/cache" GITHUB_PATH="$T/dynamic-root/path" \
  bash "$T/dynamic-root/.github/actions/setup-pinned-node/ensure-node.sh" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/dynamic-root/path") == "$T/dynamic-root/cache/node/24.21.0/x64/bin" ]]; then
  ok "ensure-node locates ancestor .node-version dynamically without an explicit path argument"
else
  bad "ensure-node locates ancestor .node-version dynamically" "rc=$rc path=$(cat "$T/dynamic-root/path") out=$out"
fi

mkdir -p "$T/rc-populate" "$T/rc-temp"
printf '24.21.0\n' >"$T/rc-populate/.node-version"
: >"$T/rc-populate/path"
out=$(cd "$T/rc-populate" && env -i PATH="$PATH" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/rc-cache-1" RUNNER_TEMP="$T/rc-temp" \
  GITHUB_PATH="$T/rc-populate/path" NODE_DIST_URL="file://$T/dist-good" \
  NODE_RELEASE_KEYRING="$T/signer/pubring.kbx" bash "$SCRIPT" "$T/rc-populate/.node-version" 2>&1)
rc=$?
rc_node_dir="$T/rc-temp/ci-workflows-release-cache/node/v24.21.0"
if [[ $rc -eq 0 && -f "$rc_node_dir/SHASUMS256.txt" && -f "$rc_node_dir/SHASUMS256.txt.sig" &&
  -f "$rc_node_dir/node-v24.21.0-linux-x64.tar.gz" ]]; then
  ok "install-node populates RUNNER_TEMP/ci-workflows-release-cache/node with verified tarball, SHASUMS256.txt, and .sig"
else
  bad "install-node populates release-cache/node" "rc=$rc out=$out"
fi

mkdir -p "$T/rc-hit"
printf '24.21.0\n' >"$T/rc-hit/.node-version"
: >"$T/rc-hit/path"
out=$(cd "$T/rc-hit" && env -i PATH="$PATH" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/rc-cache-2" RUNNER_TEMP="$T/rc-temp" \
  GITHUB_PATH="$T/rc-hit/path" NODE_DIST_URL="file://$T/no-such-dist" \
  NODE_RELEASE_KEYRING="$T/signer/pubring.kbx" bash "$SCRIPT" "$T/rc-hit/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/rc-hit/path") == "$T/rc-cache-2/node/24.21.0/x64/bin" &&
$out == *"Good signature from \"signer <signer@example.invalid>\""* &&
$out == *"Verified cached node-v24.21.0-linux-x64.tar.gz"* ]]; then
  ok "install-node re-verifies gpgv + sha256sum on release-cache hit without network download"
else
  bad "install-node re-verifies release-cache hit" "rc=$rc path=$(cat "$T/rc-hit/path") out=$out"
fi

mkdir -p "$T/rc-tamper" "$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0"
cp "$rc_node_dir"/* "$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0/"
printf 'corrupted' >>"$T/rc-temp-tamper/ci-workflows-release-cache/node/v24.21.0/node-v24.21.0-linux-x64.tar.gz"
printf '24.21.0\n' >"$T/rc-tamper/.node-version"
: >"$T/rc-tamper/path"
out=$(cd "$T/rc-tamper" && env -i PATH="$PATH" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/rc-cache-tamper" RUNNER_TEMP="$T/rc-temp-tamper" \
  GITHUB_PATH="$T/rc-tamper/path" NODE_DIST_URL="file://$T/dist-bad" \
  NODE_RELEASE_KEYRING="$T/signer/pubring.kbx" bash "$SCRIPT" "$T/rc-tamper/.node-version" 2>&1)
rc=$?
if [[ $rc -ne 0 && -z $(cat "$T/rc-tamper/path") && ! -e "$T/rc-cache-tamper/node/24.21.0/x64.complete" &&
$out == *"failed verification"* ]]; then
  ok "install-node refuses a tampered cached tarball in release-cache before extracting"
else
  bad "install-node refuses tampered cached tarball" "rc=$rc path=$(cat "$T/rc-tamper/path") out=$out"
fi

mkdir -p "$T/rc-recover"
printf '24.21.0\n' >"$T/rc-recover/.node-version"
: >"$T/rc-recover/path"
out=$(cd "$T/rc-recover" && env -i PATH="$PATH" RUNNER_OS=Linux RUNNER_ARCH=X64 \
  RUNNER_TOOL_CACHE="$T/rc-cache-recover" RUNNER_TEMP="$T/rc-temp-tamper" \
  GITHUB_PATH="$T/rc-recover/path" NODE_DIST_URL="file://$T/dist-good" \
  NODE_RELEASE_KEYRING="$T/signer/pubring.kbx" bash "$SCRIPT" "$T/rc-recover/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/rc-recover/path") == "$T/rc-cache-recover/node/24.21.0/x64/bin" &&
$out == *"failed verification; downloading fresh copy"* &&
$out == *"Installed node-v24.21.0-linux-x64.tar.gz"* ]]; then
  ok "install-node recovers from corrupt release-cache by downloading and re-verifying a fresh copy"
else
  bad "install-node recovers from corrupt release-cache" "rc=$rc out=$out"
fi

mkdir -p "$T/ensure-arm64/cache/node/24.21.0/arm64/bin"
printf '#!/bin/sh\necho v24.21.0\n' >"$T/ensure-arm64/cache/node/24.21.0/arm64/bin/node"
chmod +x "$T/ensure-arm64/cache/node/24.21.0/arm64/bin/node"
touch "$T/ensure-arm64/cache/node/24.21.0/arm64.complete"
: >"$T/ensure-arm64/path"
out=$(env -i PATH="$T/ensure-mise/bin" HOME="$T/ensure-arm64/empty" RUNNER_OS=Linux RUNNER_ARCH=ARM64 \
  RUNNER_TOOL_CACHE="$T/ensure-arm64/cache" GITHUB_PATH="$T/ensure-arm64/path" \
  bash "$ENSURE" "$T/ensure-mise/.node-version" 2>&1)
rc=$?
if [[ $rc -eq 0 && $(cat "$T/ensure-arm64/path") == "$T/ensure-arm64/cache/node/24.21.0/arm64/bin" ]]; then
  ok "ensure-node selects arm64 tool-cache node on Linux ARM64"
else
  bad "ensure-node selects arm64 tool-cache node on Linux ARM64" "rc=$rc path=$(cat "$T/ensure-arm64/path") out=$out"
fi

report
