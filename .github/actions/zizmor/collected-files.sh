# shellcheck shell=bash

# zizmor's own directory walk skips what ignore files hide, so the files it would collect are passed by name: https://docs.zizmor.sh/usage/#input-collection
collected() {
  local target=$1 prefix=${1%/}/ within=${1%/}/ kinds top file LC_ALL=C
  if [[ ! -d "$target" ]]; then
    printf '%s\0' "$target"
    return
  fi
  [[ "$target" == . ]] && prefix=
  kinds='(^|/)(\.github/workflows/[^/]+\.ya?ml|dependabot\.ya?ml|\.pre-commit-(config|hooks)\.yaml|action\.ya?ml)$'
  top=$(git -C "$target" rev-parse --show-toplevel)
  if [[ "$top" == "$(cd -- "$target" && pwd -P)" ]]; then
    within=
    kinds='^(\.github/(workflows/[^/]+|dependabot)\.ya?ml|\.pre-commit-(config|hooks)\.yaml)$|(^|/)action\.ya?ml$'
  fi
  git -C "$target" ls-files -z | while IFS= read -r -d '' file; do
    [[ "$within$file" =~ $kinds ]] || continue
    printf '%s\0' "$prefix$file"
  done
}
