#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit
# shellcheck source=lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/lib.sh"

ref="${STANDARDS_REF:-main}"
url="${STANDARDS_URL:-https://github.com/melodic-software/standards.git}"
into="${1:-}"
root="${STANDARDS_DIR:-${RUNNER_TEMP:?RUNNER_TEMP is not set}/ci-workflows-standards}"

[[ ! -e $root/.git ]] ||
  standards_fail "STANDARDS_DIR=$root is a Git working tree, but this script keeps its downloads in that folder. It wrote nothing. Fix: unset STANDARDS_DIR for this command, or set it to a folder for the downloads. Not a fix: deleting .git."
mkdir -p "$root"
if [[ $ref =~ ^[0-9a-f]{40}$ ]]; then
  sha="$ref"
else
  git check-ref-format "refs/heads/$ref" ||
    standards_fail "standards ref '$ref' is neither a full commit SHA nor a branch name"
  memo="$root/ref-${ref//\//%}"
  sha=""
  [[ ! -f $memo ]] || sha="$(<"$memo")"
  if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
    export WANT="refs/heads/$ref"
    [[ -z $into ]] || sha="$(standards_fetch_branch "$into" "$url" "$ref")"
  fi
  if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
    listing="$(standards_retry 15 "git ls-remote of standards $ref" git --git-dir=/dev/null ls-remote "$url" "$WANT")"
    # ls-remote matches a pattern as a ref's tail, so only an exact name counts:
    # https://git-scm.com/docs/git-ls-remote
    sha="$(awk '$2 == ENVIRON["WANT"] { print $1 }' <<<"$listing")"
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || standards_fail "melodic-software/standards has no branch $ref"
  fi
  if [[ ! -f $memo || "$(<"$memo")" != "$sha" ]]; then
    printf '%s\n' "$sha" >"$memo.$$"
    mv -f -- "$memo.$$" "$memo"
  fi
fi

recorded="$root/recorded-$sha"
if [[ ! -e $recorded ]]; then
  : >"$recorded"
  echo "download-standards: melodic-software/standards $ref is $sha" >&2
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf "Standards: melodic-software/standards at [\`%s\`](https://github.com/melodic-software/standards/tree/%s) (ref \`%s\`).\n" \
      "$sha" "$sha" "$ref" >>"$GITHUB_STEP_SUMMARY"
  fi
fi
printf '%s\n' "$sha"
