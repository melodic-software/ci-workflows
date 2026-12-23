# shellcheck shell=bash

standards_fail() {
  echo "::error::download-standards: $*" >&2
  exit 1
}

standards_retry() {
  local what="$1" attempt=0 status
  shift
  while :; do
    status=0
    timeout 60 "$@" || status=$?
    ((status == 0)) && return 0
    ((++attempt < 3)) || standards_fail "$what failed after 3 tries (exit $status)"
    echo "::warning::download-standards: $what failed on try $attempt (exit $status); retrying" >&2
    sleep "$((RANDOM % (2 * attempt + 1)))"
  done
}

standards_own_file() {
  local source="$1" checkout
  checkout="$(bash "${BASH_SOURCE[0]%/*}/checkout.sh")" || return 2
  if [[ ! -f $checkout/$source ]]; then
    echo "::error::melodic-software/standards at ${checkout##*/} has no $source. Fix: restore $source in melodic-software/standards. Not a fix: turning this check off." >&2
    return 2
  fi
  printf '%s\n' "$checkout/$source"
}

standards_file() {
  local given="$1" source="$2" checkout
  checkout="$(bash "${BASH_SOURCE[0]%/*}/checkout.sh")" || return 2
  if [[ ! -f $checkout/$source ]]; then
    echo "::error::the repository has no $given, and melodic-software/standards at ${checkout##*/} has no $source. Fix: restore $source in melodic-software/standards, or commit $given in this repository if it needs its own rules. Not a fix: an empty $given." >&2
    return 2
  fi
  printf '%s\n' "$checkout/$source"
}

standards_config() {
  local given="$1" default="$2" source="$3" file
  if [[ -n ${BASE_SETTINGS:-} ]]; then
    printf '%s\n' "$BASE_SETTINGS"
    return 0
  fi
  if [[ -e $given || -L $given ]]; then
    printf '%s\n' "$given"
    return 0
  fi
  if [[ $given != "$default" ]]; then
    echo "::error::config file not found: $given. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. To use the shared file from melodic-software/standards, leave that input out. Not a fix: an empty file at that path." >&2
    return 2
  fi
  file="$(standards_file "$given" "$source")" || return 2
  file="${file%"/$source"}"
  echo "The repository has no $given; using $source from melodic-software/standards at ${file##*/}." >&2
  printf '%s\n' "$file/$source"
}

standards_base_fail() {
  echo "::error::cannot tell which settings the base branch has: $*. A change may not be judged by its own settings alone, so this check stops. Fix: re-run the job. If it fails again, correct the cause named here. Not a fix: editing the settings file or removing this check." >&2
}

standards_base_api() {
  local answer="$1" attempt=0 problem
  shift
  until GH_PROMPT_DISABLED=1 gh api "$@" >"$answer" 2>"$answer.err"; do
    problem="$(head -n1 -- "$answer.err")"
    [[ $problem != *'Not Found (HTTP 404)' ]] || return 1
    if ((++attempt == 3)) || [[ $problem == *'(HTTP 4'* ]]; then
      standards_base_fail "GitHub answered '${problem:-nothing}'"
      return 2
    fi
    sleep "$((attempt * 2))"
  done
}

standards_queue_target() {
  local branch
  if ! branch="$(jq -er '.merge_group.base_ref | strings | select(startswith("refs/heads/"))' "${GITHUB_EVENT_PATH:-}" 2>/dev/null)"; then
    standards_base_fail 'the merge_group event names no target branch'
    return 2
  fi
  git rev-parse --verify --quiet "refs/remotes/origin/${branch#refs/heads/}^{commit}" || printf '%s\n' "$branch"
}

standards_base_commit() {
  local work="$1" base="${BASE_SHA:-}" head commit parents=()
  if [[ ${EVENT_NAME:-} == merge_group ]]; then
    standards_queue_target
    return
  fi
  if ! head="$(git rev-parse --verify HEAD)"; then
    standards_base_fail 'this folder is not a Git checkout'
    return 2
  fi
  # HEAD^1 does not resolve in a depth-1 checkout, but the commit object still names its parents:
  # https://git-scm.com/docs/shallow
  if [[ ${EVENT_NAME:-} == pull_request && $head == "${GITHUB_SHA:-}" ]]; then
    commit="$(git cat-file commit "$head")"
    mapfile -t parents < <(sed -n '/^$/q; s/^parent //p' <<<"$commit")
  fi
  if ((${#parents[@]} == 2)); then
    base="${parents[0]}"
  elif [[ ! $base =~ ^[0-9a-f]{40}$ ]]; then
    standards_base_fail "the ${EVENT_NAME:-} event has no base commit"
    return 2
  else
    if ! standards_base_api "$work/merge-base" "repos/${GITHUB_REPOSITORY:-}/compare/$base...$head" --jq .merge_base_commit.sha; then
      standards_base_fail "GitHub has no common commit for $base and $head"
      return 2
    fi
    base="$(<"$work/merge-base")"
  fi
  printf '%s\n' "$base"
}

standards_base_file() {
  local base="$1" path="$2" copy="$3" entry
  export GIT_TERMINAL_PROMPT=0
  if entry="$(git ls-tree "$base" -- "$path" 2>/dev/null)"; then
    [[ -n $entry ]] || return 1
    if [[ $entry == 100* ]] && git cat-file blob "$base:$path" >"$copy" 2>/dev/null; then
      return 0
    fi
  fi
  path="$(jq -rn --arg path "$path" '$path | split("/") | map(@uri) | join("/")')" || return 2
  standards_base_api "$copy" -H 'Accept: application/vnd.github.raw+json' \
    "repos/${GITHUB_REPOSITORY:-}/contents/$path?ref=$base"
}

standards_base_config() {
  local given="$1" source="$3" path base base_name work copy found in_tree=false edit used
  local subject='This change' queue_help=''
  local base_names=("${@:4}")
  ((${#base_names[@]} > 0)) || base_names=("$given")
  case "${EVENT_NAME:-}" in
    pull_request | pull_request_target | merge_group) ;;
    *) return 0 ;;
  esac
  path="$(realpath -ms --relative-to=. -- "$given")" || return 2
  if [[ $path == ../* ]]; then
    standards_base_fail "$given is outside this repository"
    return 2
  fi
  [[ ! -e $given && ! -L $given ]] || in_tree=true
  work="$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is not set}/base-settings.XXXXXX")" || return 2
  base="$(standards_base_commit "$work")" || return 2
  base_name="the base commit ${base:0:9}"
  [[ $base != refs/heads/* ]] || base_name="the tip of ${base#refs/heads/}"
  for path in "${base_names[@]}"; do
    path="$(realpath -ms --relative-to=. -- "$path")" || return 2
    copy="$work/${path##*/}"
    found=0
    standards_base_file "$base" "$path" "$copy" || found=$?
    ((found == 1)) || break
  done
  case "$found" in
    0)
      if [[ $in_tree == true && $(git hash-object --path="$given" -- "$given" 2>/dev/null) == "$(git hash-object --no-filters -- "$copy")" ]]; then
        return 0
      fi
      edit=edits
      [[ $in_tree == true ]] || edit=removes
      used="$path as it is at $base_name"
      ;;
    1)
      [[ $in_tree == true ]] || return 0
      copy="$(standards_file "$given" "$source")" || return 2
      edit=adds
      used="$given from melodic-software/standards, because $base_name has none"
      ;;
    *) return 2 ;;
  esac
  if [[ $EVENT_NAME == merge_group ]]; then
    subject='This merge group'
    queue_help=" If your pull request does not touch $given, one ahead of it in the queue does: wait until that one has merged or left the queue, then queue yours again."
  fi
  echo "::notice title=Settings before this change::$subject $edit $given. A change may not be judged by its own settings alone, so this check runs twice, and both runs must pass: first with $used, then with the settings of this change. After the merge, only the new settings apply. If the first run fails and the code is right, merge the edit of $given on its own first.$queue_help If the code fails the old settings without this change too, that edit fails as well, so correct the code instead: https://github.com/melodic-software/ci-workflows/blob/main/docs/automation-policy.md#a-change-cannot-loosen-its-own-checks" >&2
  printf '%s\n' "$copy"
}

standards_check_base() {
  local base_settings
  [[ -z ${BASE_SETTINGS:-} ]] || return 0
  base_settings="$(standards_base_config "$@")" || return 2
  unset GH_TOKEN
  [[ -n $base_settings ]] || return 0
  echo "Checking with the settings from before this change:"
  BASE_SETTINGS="$base_settings" bash "${BASH_SOURCE[1]}" || return
  echo "Checking with the settings of this change:"
}
