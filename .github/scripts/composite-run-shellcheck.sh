# shellcheck shell=bash
set -euo pipefail
# Why: `wait "$!"` after `< <(...)` sometimes loses the status of a command that already ended.
shopt -s lastpipe inherit_errexit

# shellcheck source=../actions/_shared/run-in-batches.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../actions/_shared/run-in-batches.sh"
# shellcheck source=../actions/_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../actions/_shared/workflow-command.sh"

sanitize_expressions() {
  awk -v quote="'" '
    # Equal length per line: every byte of the span becomes an underscore except
    # a newline, which stays a newline.
    function fill(span) {
      gsub(/[^\n]/, "_", span)
      return span
    }

    # The index of the close marker ending the span opened at `s`, or 0 when
    # that opener is unterminated. Scanning starts just past the opener, so its
    # own trailing `{` can never be read as the first half of a close marker. A
    # doubled quote — the expression syntax escape for a literal one — toggles
    # twice and so is inert, which is exactly how the runner absorbs it.
    function span_end(text, s,   n, i, c, quoted) {
      n = length(text)
      for (i = s + 3; i <= n; i++) {
        c = substr(text, i, 1)
        if (c == quote) {
          quoted = !quoted
        } else if (quoted) {
          continue
        } else if (c == "}" && substr(text, i - 1, 1) == "}") {
          return i
        } else if (substr(text, i, 3) == "${{") {
          return 0
        }
      }
      return 0
    }

    { src = src $0 ORS }
    END {
      out = ""
      while ((s = index(src, "${{")) > 0) {
        e = span_end(src, s)
        if (e == 0) {
          out = out substr(src, 1, s + 2)
          src = substr(src, s + 3)
          continue
        }
        out = out substr(src, 1, s - 1) fill(substr(src, s, e - s + 1))
        src = substr(src, e + 1)
      }
      printf "%s%s", out, src
    }
  '
}

files=("$@")
if [[ ${#files[@]} -eq 0 ]]; then
  git ls-files -z -- ':(glob)**/action.yml' ':(glob)**/action.yaml' ':(exclude,glob)**/fixtures/**' | mapfile -d '' -t files || {
    echo '::error::composite-run-shellcheck: git cannot list the action files. Fix: check out the repository and run this from its root. Not a fix: switching actionlint off.'
    exit 1
  }
  if [[ ${#files[@]} -eq 0 ]]; then
    echo 'composite-run-shellcheck: git tracks no action.yml or action.yaml outside fixtures folders, so there is nothing to check.'
    exit 0
  fi
fi

for file in "${files[@]}"; do
  case "$file" in
    /* | [A-Za-z]:[/\\]*) reason='an absolute path' ;;
    .. | ../* | */.. | */../*) reason='a path with a ".." component' ;;
    *) continue ;;
  esac
  problem="'$file' is $reason; each argument must be a repo-relative path — run from the repository root."
  printf '::error::composite-run-shellcheck: %s\n' "$(escape_data "$problem")"
  exit 1
done

workdir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/composite-run-shellcheck.XXXXXXXX")"
trap 'rm -rf -- "$workdir"' EXIT

bash_scripts=()
sh_scripts=()
declare -A shell_by_b64=()
for file in "${files[@]}"; do
  shown_file="$(plain_text "$file")"
  file_property="$(escape_property "$file")"
  printf 'visit %s\n' "$shown_file"

  dump="$(yq -r '
    (.runs.steps |= (if tag == "!!seq" then [.[] | (.parallel // [.])[]] else . end)) | (
      "USING " + (.runs.using // ""),
      "EXPECTED " + ((.runs.steps // []) | [.[] | select(has("run")) | select((.shell // "") | test("^(([^ ]*/)?env +(-S +)?)?([^ ]*/)?(bash|sh)( |$)"))] | length | tostring),
      ((.runs.steps // []) | to_entries[] | select(.value | has("run")) | "STEP " + (.key | tostring) + " " + ((.value.shell // "") | @base64) + " " + ((.value.run // "") | @base64))
    )
  ' "$file")"
  using=""
  expected=""
  produced=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ -z "$using" && "$line" == 'USING '* ]]; then
      using="${line#USING }"
      if [[ "$using" != composite ]]; then
        printf 'skip %s: runs.using is %s, not composite\n' "$shown_file" "$(plain_text "${using:-<unset>}")"
        break
      fi
      continue
    fi
    case "$line" in
      'EXPECTED '*)
        expected="${line#EXPECTED }"
        ;;
      'STEP '*)
        rest="${line#STEP }"
        index="${rest%% *}"
        rest="${rest#* }"
        shell_b64="${rest%% *}"
        run_b64="${rest#* }"
        if [[ ! "$index" =~ ^[0-9]+$ ]]; then
          echo "::error file=$file_property::composite-run-shellcheck: runs.steps is not a sequence (key '$index')."
          exit 1
        fi
        shell=''
        if [[ -n "$shell_b64" ]]; then
          if [[ ! -v shell_by_b64["$shell_b64"] ]]; then
            shell_by_b64["$shell_b64"]="$(printf '%s' "$shell_b64" | base64 -d)"
          fi
          shell="${shell_by_b64["$shell_b64"]}"
        fi
        if [[ -z "$shell" ]]; then
          echo "::error file=$file_property::composite-run-shellcheck: runs.steps[$index] has a run: block with no shell:; refusing to guess the dialect."
          exit 1
        fi
        read -r -a command <<<"$shell"
        [[ "${command[0]##*/}" != env ]] || command=("${command[@]:1}")
        [[ "${command[0]:-}" != -S ]] || command=("${command[@]:1}")
        leading="${command[0]:-}"
        leading="${leading##*/}"
        case "$leading" in
          bash) dialect='bash' ;;
          sh) dialect='sh' ;;
          *)
            printf 'skip %s runs.steps[%s]: shell is %s, not bash/sh\n' "$shown_file" "$index" "$(plain_text "$shell")"
            continue
            ;;
        esac
        relative="$file.step-$index.$dialect"
        destination="$workdir/$relative"
        [[ -d "${destination%/*}" ]] || mkdir -p -- "${destination%/*}"
        if [[ "$dialect" == bash ]]; then
          shell_options='set -eo pipefail'
          bash_scripts+=("$relative")
        else
          shell_options='set -e'
          sh_scripts+=("$relative")
        fi
        {
          echo "$shell_options"
          printf '%s' "$run_b64" | base64 -d | sanitize_expressions
        } >"$destination"
        produced=$((produced + 1))
        printf 'check %s runs.steps[%s] (shell: %s)\n' "$shown_file" "$index" "$dialect"
        ;;
      *) ;;
    esac
  done <<<"$dump"

  if [[ "$using" != composite ]]; then
    continue
  fi

  if [[ "$produced" -ne "$expected" ]]; then
    echo "::error file=$file_property::composite-run-shellcheck: extracted $produced of $expected bash/sh run: block(s)."
    exit 1
  fi
done

total=$((${#bash_scripts[@]} + ${#sh_scripts[@]}))
if [[ "$total" -eq 0 && $# -eq 0 ]]; then
  echo 'composite-run-shellcheck: no run: step of the actions named above has bash or sh as its shell, so there is nothing to check.'
  exit 0
fi
if [[ "$total" -eq 0 ]]; then
  echo '::error::composite-run-shellcheck: no bash/sh run: block was extracted; the file set or the extraction is wrong.'
  exit 1
fi

# actionlint's exclusions for run: scripts: false positives from CI-only sources, step env: and the ${{ }} substitution
# https://github.com/rhysd/actionlint/blob/main/rule_shellcheck.go
excluded_codes='SC1091,SC2194,SC2050,SC2153,SC2154,SC2157,SC2043'
shellcheck_args=(--norc -x "--exclude=$excluded_codes")

printf 'Checking %d embedded run: block(s); reported line N is line N-1 of the run: body.\n' "$total"
status=0
cd -- "$workdir"

run_embedded_shellcheck() {
  local shell="$1"
  shift
  run_in_batches composite-run-shellcheck 4 "$((($# + 3) / 4))" \
    shellcheck "${shellcheck_args[@]}" "--shell=$shell" -- "$@"
}

if [[ ${#bash_scripts[@]} -gt 0 ]]; then
  # shellcheck disable=SC2310 # run_embedded_shellcheck records every batch status explicitly.
  run_embedded_shellcheck bash "${bash_scripts[@]}" || status=$?
fi
if [[ ${#sh_scripts[@]} -gt 0 ]]; then
  sh_status=0
  # shellcheck disable=SC2310 # run_embedded_shellcheck records every batch status explicitly.
  run_embedded_shellcheck sh "${sh_scripts[@]}" || sh_status=$?
  ((sh_status <= status)) || status=$sh_status
fi
if [[ "$status" -ne 0 ]]; then
  echo '::error::composite-run-shellcheck: ShellCheck reports the run: steps named above as <action file>.step-<index in runs.steps>.<shell>; line N there is line N-1 of the run: body. Fix: correct that code, or move it to a script file and correct it there. Not a fix: a shellcheck disable comment, or switching actionlint off.'
fi
exit "$status"
