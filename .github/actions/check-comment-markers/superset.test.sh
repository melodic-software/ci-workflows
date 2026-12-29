#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=coarse-prefilter.sh
source "$here/coarse-prefilter.sh"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
standards="${REAL_STANDARDS_ROOT:-$(STANDARDS_DIR='' RUNNER_TEMP="${RUNNER_TEMP:-$temporary_directory}" bash "$here/../download-standards/checkout.sh")}"
# shellcheck source=/dev/null
source "$standards/components/comment-hygiene/comment-hygiene-patterns.sh"

coarse_re="$(chp::coarse_re)"
failures=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}

assert_caught() {
  local desc=$1 line=$2 scan_rc=0
  chp::scan_text "$line" >/dev/null || scan_rc=$?
  if [[ "$scan_rc" -eq 0 ]]; then
    fail "library did not flag [$desc]: $line"
    return
  fi
  if ! grep -qiE "$coarse_re" <<<"$line"; then
    fail "prefilter dropped a real violation — fail-open [$desc]: $line"
  fi
}

assert_clean() {
  local desc=$1 line=$2 scan_rc=0
  chp::scan_text "$line" >/dev/null || scan_rc=$?
  if [[ "$scan_rc" -ne 0 ]]; then
    fail "library flagged a clean line [$desc]: $line"
  fi
}

assert_caught 'TODO marker' '# TODO refactor this'
assert_caught 'FIXME marker' '// FIXME later'
assert_caught 'HACK marker' '/* HACK around the bug */'
assert_caught 'XXX marker' '   * XXX revisit'
assert_caught 'cc-issue marker' '<!-- cc-issue pending -->'
assert_caught 'closing keyword fixes' '# fixes #12'
assert_caught 'closing keyword resolves' '// resolves #42'
assert_caught 'closing keyword closed' '# closed #7'
assert_caught 'issue reference (no #)' '# issue 5'
assert_caught 'issues reference (#)' '# issues: #3'
assert_caught 'tracked reference' '# tracked #7'
assert_caught 'owner/repo#N reference' '# org/app#123'
assert_caught 'GH-N reference' '# GH-42'
assert_caught 'PR #N reference' '# PR #9'

assert_clean 'plain prose' '# just a normal comment'
assert_clean 'fix without an issue #' '# fix the broken handle'

if [[ "$failures" -gt 0 ]]; then
  printf '%d assertion(s) failed.\n' "$failures" >&2
  exit 1
fi
echo 'comment-hygiene prefilter is a superset of the policy library.'
