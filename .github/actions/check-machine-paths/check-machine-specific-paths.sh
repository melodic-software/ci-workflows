#!/usr/bin/env bash
# POSIX ERE only: BSD grep lacks -P. https://man.freebsd.org/cgi/man.cgi?query=grep
set -euo pipefail

# shellcheck source=/dev/null
source "${STANDARDS_DIR:?name a checkout of melodic-software/standards}/components/path-detection/machine-path-patterns.sh"
# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

PATH_BOUNDARY="(^|[[:space:]\"'\`(=]|file://)"
MACOS_PATTERN="${PATH_BOUNDARY}${HPP_MACOS_USER_BODY:?}"
LINUX_PATTERN="${PATH_BOUNDARY}${HPP_LINUX_USER_BODY:?}"
ALLOW_MARKER='machine-path:allow'
MAX_HITS_SHOWN=20

span_child_is_punctuation_only() {
  local child=$1 rest ellipsis
  [[ -n "$child" ]] || return 1
  # Explicit status: this predicate is called from if, which suppresses set -e:
  # https://www.gnu.org/software/bash/manual/html_node/The-Set-Builtin.html
  rest="$(printf '%s' "$child" | LC_ALL=C tr -d '[:punct:]')" || return 1
  ellipsis="$(printf '\342\200\246')" || return 1
  rest="${rest//$ellipsis/}"
  [[ -z "$rest" ]]
}

filter_machine_path_hits() {
  local pattern=$1
  local line rest content spans span child trimmed
  local macos=0 keep extracted
  local -a kept=()
  if [[ "$pattern" == "$MACOS_PATTERN" ]]; then
    macos=1
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" ]] && continue
    case "$line" in
      *:*:*)
        rest="${line#*:}"
        content="${rest#*:}"
        [[ "$content" == *"$ALLOW_MARKER"* ]] && continue
        ;;
      *)
        kept+=("$line")
        continue
        ;;
    esac
    spans="$(printf '%s\n' "$content" | grep -oE -- "$pattern" || true)"
    keep=0
    extracted=0
    if [[ -n "$spans" ]]; then
      while IFS= read -r span || [[ -n "$span" ]]; do
        [[ -z "$span" ]] && continue
        extracted=1
        child="${span##*[/\\]}"
        # shellcheck disable=SC2310 # predicate; a printf or tr failure returns 1 and the span stays a finding.
        if span_child_is_punctuation_only "$child"; then
          continue
        fi
        if [[ "$macos" -eq 1 ]]; then
          trimmed="$child"
          while [[ "$trimmed" =~ [^A-Za-z0-9._-]$ ]]; do
            trimmed="${trimmed%?}"
          done
          trimmed="${trimmed%.}"
          if [[ "$trimmed" == "Shared" ]]; then
            continue
          fi
        fi
        keep=1
        break
      done <<<"$spans"
    fi
    if [[ "$extracted" -eq 0 || "$keep" -eq 1 ]]; then
      kept+=("$line")
    fi
  done
  if [[ "${#kept[@]}" -eq 0 ]]; then
    return 0
  fi
  printf '%s\n' "${kept[@]}"
}

run_check() {
  local label=$1 pattern=$2 matches rc=0 filtered
  local -a hits=()
  matches=$(git grep -nIE "$pattern" -- "${scan_paths[@]}" "${excludes[@]}") || rc=$?
  if [[ "$rc" -ne 0 && "$rc" -ne 1 ]]; then
    echo "::error::git grep failed (exit $rc) scanning for ${label} — refusing to pass without a full scan." >&2
    exit 1
  fi
  if [[ -n "$matches" ]]; then
    filtered="$(
      set -e
      filter_machine_path_hits "$pattern" <<<"$matches"
    )"
    if [[ -n "$filtered" ]]; then
      echo "Machine-specific path detected (${label}):" >&2
      mapfile -t hits <<<"$filtered"
      hits=("${hits[@]%$'\r'}")
      print_names "${hits[@]:0:MAX_HITS_SHOWN}" >&2
      if ((${#hits[@]} > MAX_HITS_SHOWN)); then
        echo "showing $MAX_HITS_SHOWN of ${#hits[@]}" >&2
      fi
      echo "" >&2
      failed=1
    fi
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  read -ra scan_paths <<<"${EXTENSIONS:-}"
  read -ra excludes <<<"${EXCLUDE:-}"

  failed=0
  run_check "Windows user path" "${HPP_WIN_USER_BODY:?}"
  run_check "macOS user path" "$MACOS_PATTERN"
  run_check "Linux user path" "$LINUX_PATTERN"

  run_check "Windows repo path" "${HPP_WIN_REPO_BODY:?}"
  run_check "Escaped Windows repo path" "${HPP_ESCAPED_WIN_REPO_BODY:?}"

  echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
  if [[ "$failed" -ne 0 ]]; then
    echo "::error::check-machine-paths: each file and line above holds a path that exists on one machine only. Fix: use a path relative to the repository, a variable such as \$HOME, or a placeholder such as <repo-root> or <user>. Not a fix: splitting or escaping the path to dodge the pattern, a $ALLOW_MARKER marker on a path that you can change, or excluding the file." >&2
    exit 1
  fi

  echo "No machine-specific absolute paths detected."
fi
