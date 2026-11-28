#!/usr/bin/env bash
# shellcheck disable=SC2310  # copy, copy_index and reader answer through their return code; callers branch on it
# The criteria step of pr-review-cli and pr-review: the review criteria in effect, per the
# standards contract's "Review criteria: REVIEW.md" in claude-code-plugins
# (docs/contracts/standards/README.md). The composition is that repository's
# own org-standards.sh, run from a claude-code-plugins clone the calling job
# makes. Runs in the head checkout. Any miss writes no line, and the review reads the
# repository's REVIEW.md as before.
set -euo pipefail

# Inherited workflow and step environment variables.
: "${GITHUB_OUTPUT:=}"
: "${LANE_DIR:=}"
: "${SOURCE:=}"
: "${STANDARDS_DIR:=}"
: "${STANDARDS_SHA:=}"

ORG_REPOSITORY=melodic-software/standards

# The org layer is opt-in: the checkout's docs/conventions/source-control.yaml
# names the standards repository (download-standards/named.sh).
config=docs/conventions/source-control.yaml
named_sh="$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/named.sh"
source_control=""
if [[ -f "$config" ]] && [[ ! -L "$config" ]]; then
  source_control=$(<"$config")
fi
named=$(bash "$named_sh" <<<"$source_control" 2>/dev/null) || {
  echo "No org layer: $config names ${named:-no standards_repository}, not $ORG_REPOSITORY; the review reads the repository's REVIEW.md alone."
  exit 0
}
if [[ -z "$STANDARDS_DIR" ]] || [[ ! -d "$STANDARDS_DIR" ]]; then
  echo "::warning::the $ORG_REPOSITORY checkout is missing; the review reads the repository's REVIEW.md alone"
  exit 0
fi
script="$SOURCE/plugins/review/scripts/org-standards.sh"
if [[ ! -f "$script" ]]; then
  echo "::warning::claude-code-plugins has no $script; the review reads the repository's REVIEW.md alone"
  exit 0
fi
if [[ -L REVIEW.md ]] || { [[ -e REVIEW.md ]] && [[ ! -f REVIEW.md ]]; }; then
  echo "::warning::the head's REVIEW.md is not a regular file; the review reads the repository's REVIEW.md alone"
  exit 0
fi

# Every write goes into a directory this step creates. The head may commit
# anything under LANE_DIR, symlinks included, so nothing is written to a path
# it could have placed: mktemp -d makes a new directory with an unpredictable
# name and fails rather than reuse one.
if [[ -L "$LANE_DIR" ]] || { [[ -e "$LANE_DIR" ]] && [[ ! -d "$LANE_DIR" ]]; }; then
  echo "::warning::$LANE_DIR is not a directory; the review reads the repository's REVIEW.md alone"
  exit 0
fi
mkdir -p "$LANE_DIR"
out=$(mktemp -d "$LANE_DIR/criteria.XXXXXXXX")
criteria="$out/review-criteria.md"
org="$out/org"

status=0
STANDARDS_DIR=$STANDARDS_DIR bash "$script" review --root "$PWD" >"$criteria" || status=$?
case $status in
  0) ;;
  3)
    rm -f "$criteria"
    echo "Neither $ORG_REPOSITORY nor the repository has a REVIEW.md."
    ;;
  *)
    rm -rf -- "$out"
    echo "::warning::org-standards.sh review exited $status; the review reads the repository's REVIEW.md alone"
    exit 0
    ;;
esac

# The org parts the review reads, as org-standards.sh names them: REVIEW.md,
# the files its citations open, and each printed index with the top-level
# folder of each file it lists (REVIEW.md's criteria are a whole folder,
# standards/review/). The review has no shell to read the checkout itself.
mkdir "$org"
org_real=$(cd "$STANDARDS_DIR" && pwd -P)
head_real=$(pwd -P)
copy() {
  local file
  file=$(readlink -f -- "$1") || return 1
  case $file in "$org_real"/*) ;; *) return 1 ;; esac
  [[ -f "$file" ]] || return 1
  mkdir -p "$(dirname "$org/${file#"$org_real"/}")"
  cp "$file" "$org/${file#"$org_real"/}"
  printf '%s\n' "$org/${file#"$org_real"/}"
}
reader() { STANDARDS_DIR=$STANDARDS_DIR bash "$script" "$@" --root "$PWD"; }
# A printed index, its File column rewritten to the copies. Only the
# frontmatter keys, the table header and rows whose file is copied are kept,
# so no other text in the printed file reaches the review.
copy_index() {
  local index line file dest top tops=" "
  index=$(reader "$1" 2>/dev/null) && [[ -f "$index" ]] || return 1
  while IFS= read -r line; do
    case $line in
      '---' | 'standards-contract: '* | 'kind: '* | '| Surface | Applies when | File |' | '|---|---|---|' | '') printf '%s\n' "$line" ;;
      [!\|]* | '|---'* | '| Surface |'*) ;;
      *)
        IFS='|' read -r _ _ _ file _ <<<"$line"
        file=${file# }
        file=${file% }
        if dest=$(copy "$file"); then
          top=${dest#"$org"/}
          top=${top%%/*}
          if [[ "$tops" != *" $top "* ]] && [[ -d "$org_real/$top" ]]; then
            cp -R "$org_real/$top" "$org/"
            tops+="$top "
          fi
          printf '%s\n' "${line%"$file |"}$dest |"
        fi
        ;;
    esac
  done <"$index" >"$out/index.tmp"
  mv "$out/index.tmp" "$org/$2"
}
# The layout /review:code-review reads for a printed copy (its ORG STANDARDS
# paragraph), as claude-code-plugins' pr-review-main writes it: citations.tsv
# maps each citation to its copy, docs/standards/README.md is the printed
# index, and docs/guidance/README.md the advisory one.
copy "$STANDARDS_DIR/REVIEW.md" >/dev/null || true
while IFS=$'\t' read -r cite target; do
  [[ -n "$target" ]] || continue
  if dest=$(copy "${target%#*}"); then
    printf '%s\t%s#%s\n' "$cite" "$dest" "${target##*#}"
  elif file=$(readlink -f -- "${target%#*}") && [[ "$file" == "$head_real"/* ]]; then
    # The repository's own citation: the review reads the head checkout itself.
    printf '%s\t%s#%s\n' "$cite" "${file#"$head_real"/}" "${target##*#}"
  fi
done < <(reader citations 2>/dev/null || true) >"$org/citations.tsv"
mkdir -p "$org/docs/standards" "$org/docs/guidance"
copy_index index docs/standards/README.md || rm -rf -- "$org/docs/standards"
guidance_note=""
# A reader before standards-contract 2.0.0 has no guidance command.
if copy_index guidance docs/guidance/README.md; then
  guidance_note=" $org/docs/guidance/README.md is the organization's advisory guidance index: cite it only as an advisory finding, never a blocker, and below any standard it conflicts with."
else
  rm -rf -- "$org/docs/guidance"
fi

if [[ "$status" -eq 0 ]]; then
  echo "note=REVIEW CRITERIA: $criteria holds the review criteria in effect: the organization's REVIEW.md with this repository's appended, or this repository's alone. Read it in place of REVIEW.md." >>"$GITHUB_OUTPUT"
fi
echo "org-note=ORG STANDARDS: $org holds the organization's standards from $ORG_REPOSITORY@${STANDARDS_SHA:-main}.$guidance_note" >>"$GITHUB_OUTPUT"
