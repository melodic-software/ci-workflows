#!/usr/bin/env bash
set -euo pipefail

here="$(dirname "$0")"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
tampered=0000000000000000000000000000000000000000
cp "$here/../actions/actionlint/action.yml" "$work/action.yml"
jq --arg digest "$tampered" '.sourceDigest = $digest' "$here/../actions/actionlint/attestation.json" >"$work/attestation.json"
if ! grep -Fq "$tampered" "$work/attestation.json"; then
  echo '::error::Could not tamper sourceDigest in attestation.json.'
  exit 1
fi
status=0
mkdir "$work/tmp"
TMPDIR="$work/tmp" bash "$here/verify-actionlint-attestation.sh" "$work/action.yml" "$work/attestation.json" >"$work/out.txt" 2>&1 || status=$?
cat "$work/out.txt"
if ((status == 0)); then
  echo '::error::A tampered source digest unexpectedly passed attestation verification.'
  exit 1
fi
grep -F "expected SourceRepositoryDigest to be $tampered" "$work/out.txt"
if [[ -n "$(ls -A "$work/tmp")" ]]; then
  echo '::error::verify-actionlint-attestation.sh left files in its temporary directory. Remove them in its EXIT trap.'
  exit 1
fi
