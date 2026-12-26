#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${GITHUB_OUTPUT?}" "${RUNNER_TEMP?}" "${STAGE?}" "${LEG_ID?}" "${RUN_ATTEMPT?}" "${BASE_SHA?}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../actions/_shared/workflow-command.sh
source "$SCRIPT_DIR/../actions/_shared/workflow-command.sh"
rm -rf .automation-context

# The agent can write to .git, and git runs what it plants there:
# https://code.claude.com/docs/en/sandbox-reference
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
isolated="$RUNNER_TEMP/automation-export-${STAGE}-${LEG_ID}-${RUN_ATTEMPT}"
rm -rf "$isolated"
git init --quiet --bare --template= "$isolated"
mkdir -p "$isolated/objects/info"
printf '%s\n' "$PWD/.git/objects" >"$isolated/objects/info/alternates"

git_isolated() {
  git --git-dir="$isolated" --work-tree="$PWD" \
    -c core.bare=false -c core.hooksPath=/dev/null -c core.excludesFile=/dev/null \
    -c gc.auto=0 -c maintenance.auto=false "$@"
}

SANDBOX_PLACEHOLDERS=(
  .env
  .env.development
  .env.development.local
  .env.local
  .env.production
  .env.production.local
  .env.test
  .env.test.local
  .gitmodules
  .yarnrc
  .yarnrc.yml
  bunfig.toml
  pnpm-lock.yaml
  yarn.lock
)

list_empty_placeholders() {
  local name
  local -a specs=()
  for name in "${SANDBOX_PLACEHOLDERS[@]}"; do
    specs+=(":(top,literal)$name")
  done
  {
    if [[ -f .git/info/exclude ]]; then
      git_isolated ls-files --others --ignored --exclude-from=.git/info/exclude -z
    fi
    git_isolated ls-files --others --exclude-standard -z -- "${specs[@]}" |
      while IFS= read -r -d '' name; do
        [[ $name == */* ]] || printf '%s\0' "$name"
      done
  } |
    LC_ALL=C sort -zu |
    while IFS= read -r -d '' name; do
      [[ -L $name || ! -f $name || -s $name || $name == *$'\n'* || $name == *$'\r'* ]] || printf '%s\0' "$name"
    done
}

drop_deleted_and_behind_links_from_index() {
  git_isolated diff-files --ignore-submodules=dirty --diff-filter=D --name-only -z |
    git_isolated update-index -z --force-remove --stdin
}

patch_name="automation-patch-${STAGE}-${LEG_ID}-${RUN_ATTEMPT}.patch"
patch_path="$RUNNER_TEMP/$patch_name"
git_isolated read-tree "$BASE_SHA"
excluded_placeholders="$isolated/excluded-placeholders"
list_empty_placeholders >"$excluded_placeholders"
if [[ -s "$excluded_placeholders" ]]; then
  mkdir -p "$isolated/info"
  sed -z 's/[][\\*? ]/\\&/g; s|^|/|' "$excluded_placeholders" |
    tr '\0' '\n' >"$isolated/info/exclude"
  skipped_list=""
  while IFS= read -r -d '' name; do
    safe_name="$(plain_text "$name")"
    skipped_list+="${skipped_list:+, }$safe_name"
  done <"$excluded_placeholders"
  printf 'Skipping empty sandbox placeholder file(s): %s\n' "$skipped_list" >&2
fi
drop_deleted_and_behind_links_from_index
# `git add` looks for changes in a submodule under the submodule's own configuration, `update-index` only reads its HEAD:
# https://git-scm.com/docs/gitsubmodules
submodules="$isolated/submodules"
git_isolated ls-files --stage -z | sed -zn 's/^160000 [^\t]*\t//p' >"$submodules"
git_isolated update-index -z --add --remove --stdin <"$submodules"
{
  printf '.\0'
  sed -z 's/^/:(exclude,literal)/' "$submodules"
} | git_isolated add -A --pathspec-from-file=- --pathspec-file-nul
git_isolated diff --cached --binary "$BASE_SHA" >"$patch_path"
rm -rf "$isolated"
if [[ -s "$patch_path" ]]; then
  patch_kind="final"
  if [[ "${STAGE_OUTCOME:-success}" != "success" ]]; then
    patch_kind="checkpoint"
  fi
  printf 'artifact-name=%s\nartifact-path=%s\npatch-kind=%s\n' "$patch_name" "$patch_path" "$patch_kind" >>"$GITHUB_OUTPUT"
else
  printf 'patch-kind=none\n' >>"$GITHUB_OUTPUT"
fi
