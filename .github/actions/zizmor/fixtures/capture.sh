#!/usr/bin/env bash
# shellcheck shell=bash
# Runs a real zizmor binary's online audits against a local HTTPS stand-in for GitHub, so
# its error text for each API failure comes from the binary itself.
#
# Sourced by run.test.sh. Run directly to re-record the committed fixtures after a pin move:
#   bash capture.sh /path/to/zizmor
# Each errors/<case>.stderr is zizmor's stderr with the stub's port written as PORT.

capture_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The cases the classifier must tell apart: name, stub status, stub scope, action
# reference, host mode. connect-timeout is recorded by hand (see record_all).
capture_cases=(
  'api-401 401 api octo/repo@v1.0.0 stub'
  'api-403 403 api octo/repo@v1.0.0 stub'
  'git-403-url-500 403 all octo/repo500@0123456789abcdef0123456789abcdef01234567 stub'
  'api-408 408 api octo/repo@v1.0.0 stub'
  'api-429 429 api octo/repo@v1.0.0 stub'
  'api-503 503 api octo/repo@v1.0.0 stub'
  'closed-without-response 0 api octo/repo@v1.0.0 stub'
  'connect-refused 200 api octo/repo@v1.0.0 refused'
  'dns 200 api octo/repo@v1.0.0 dns'
  'tls-unknown-issuer 200 api octo/repo@v1.0.0 untrusted'
)

capture_certs() {
  local dir=$1
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$dir/ca-key.pem" -out "$dir/ca.pem" \
    -days 1 -subj /CN=zizmor-stub-ca 2>/dev/null
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$dir/other-key.pem" -out "$dir/other-ca.pem" \
    -days 1 -subj /CN=zizmor-other-ca 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout "$dir/key.pem" -out "$dir/leaf.csr" \
    -subj /CN=localhost 2>/dev/null
  printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$dir/leaf.ext"
  openssl x509 -req -in "$dir/leaf.csr" -CA "$dir/ca.pem" -CAkey "$dir/ca-key.pem" \
    -CAcreateserial -days 1 -extfile "$dir/leaf.ext" -out "$dir/cert.pem" 2>/dev/null
}

# capture_workspace DIR USES: a checkout with one workflow that calls USES, and a config
# that leaves known-vulnerable-actions as the only online audit when the stub's scope is api.
capture_workspace() {
  local dir=$1 uses=$2
  rm -rf -- "${dir:?}/ws"
  mkdir -p -- "$dir/ws/.github/workflows"
  cat >"$dir/ws/.github/workflows/w.yml" <<EOF
name: W
on: push
permissions: {}
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - uses: $uses
EOF
  printf 'rules:\n  impostor-commit: {disable: true}\n  ref-confusion: {disable: true}\n  stale-action-refs: {disable: true}\n' >"$dir/api-only.yml"
}

# capture_start DIR STATUS SCOPE: starts the stub; sets capture_pid and capture_port.
capture_start() {
  local dir=$1 status=$2 scope=$3 tries
  rm -f -- "$dir/port" "$dir/requests"
  : >"$dir/requests"
  python3 -I "$capture_dir/stub-github.py" "$dir/cert.pem" "$dir/key.pem" "$dir/port" \
    "$dir/requests" "$status" "$scope" &
  capture_pid=$!
  for ((tries = 0; tries < 100; tries++)); do
    [[ -s "$dir/port" ]] && break
    sleep 0.1
  done
  capture_port=$(<"$dir/port")
}

capture_stop() {
  kill "$capture_pid" 2>/dev/null || true
  wait "$capture_pid" 2>/dev/null || true
}

# capture_host MODE: the --gh-hostname and CA file for a host mode.
capture_host() {
  local dir=$1 mode=$2
  case $mode in
    stub) printf 'localhost:%s %s\n' "$capture_port" "$dir/ca.pem" ;;
    untrusted) printf 'localhost:%s %s\n' "$capture_port" "$dir/other-ca.pem" ;;
    refused) printf 'localhost:1 %s\n' "$dir/ca.pem" ;;
    dns) printf 'zizmor-stub.invalid %s\n' "$dir/ca.pem" ;;
    *) return 1 ;;
  esac
}

capture_normalize() {
  # Why: the C library words a failed lookup differently when no DNS server answers.
  sed -E -e 's/localhost:[0-9]+/localhost:PORT/g' \
    -e 's/(failed to lookup address information: )Temporary failure in name resolution$/\1Name or service not known/'
}

# capture_case ZIZMOR DIR NAME STATUS SCOPE USES MODE: runs one case; leaves the
# normalized stderr in DIR/NAME.stderr, stdout in DIR/NAME.stdout, the exit code in
# DIR/NAME.rc and the stub's request log in DIR/NAME.requests.
capture_case() {
  local zizmor=$1 dir=$2 name=$3 status=$4 scope=$5 uses=$6 mode=$7 host ca rc=0 config=()
  capture_workspace "$dir" "$uses"
  capture_start "$dir" "$status" "$scope"
  read -r host ca < <(capture_host "$dir" "$mode")
  [[ $scope == api ]] && config=(--config "$dir/api-only.yml")
  (cd "$dir/ws" && env -u SSL_CERT_DIR -u GITHUB_TOKEN -u ZIZMOR_GITHUB_TOKEN \
    -u ALL_PROXY -u all_proxy -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy \
    SSL_CERT_FILE="$ca" GH_TOKEN=stub-token \
    timeout 120 "$zizmor" --format=json-v1 --color=never --no-progress --gh-hostname "$host" \
    --cache-dir "$dir/cache-$name" "${config[@]}" .github/workflows \
    >"$dir/$name.stdout" 2>"$dir/$name.raw") || rc=$?
  capture_stop
  capture_normalize <"$dir/$name.raw" >"$dir/$name.stderr"
  printf '%s\n' "$rc" >"$dir/$name.rc"
  cp -- "$dir/requests" "$dir/$name.requests"
}

record_all() {
  local zizmor=$1 dir entry name status scope uses mode
  dir=$(mktemp -d)
  capture_certs "$dir"
  mkdir -p -- "$capture_dir/errors"
  for entry in "${capture_cases[@]}"; do
    read -r name status scope uses mode <<<"$entry"
    capture_case "$zizmor" "$dir" "$name" "$status" "$scope" "$uses" "$mode"
    cp -- "$dir/$name.stderr" "$capture_dir/errors/$name.stderr"
    echo "recorded $name (exit $(<"$dir/$name.rc"))"
  done
  rm -rf -- "${dir:?}"
  echo "connect-timeout.stderr is recorded by hand: point --gh-hostname at an unroutable address (10.255.255.1) and wait for the kernel's connect timeout."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  record_all "${1:?usage: capture.sh /path/to/zizmor}"
fi
