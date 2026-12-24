#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT?}" "${RUNNER_TEMP?}" "${STAGE?}" "${LEG_ID?}" "${RUN_ATTEMPT?}" "${BASE_SHA?}"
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

list_empty_placeholders() {
  local name
  git_isolated ls-files --others --ignored --exclude-from=.git/info/exclude -z |
    while IFS= read -r -d '' name; do
      [[ -L $name || ! -f $name || -s $name ]] || printf '%s\0' "$name"
    done
}

drop_deleted_and_behind_links_from_index() {
  git_isolated diff-files --ignore-submodules=dirty --diff-filter=D --name-only -z |
    git_isolated update-index -z --force-remove --stdin
}

patch_name="automation-patch-${STAGE}-${LEG_ID}-${RUN_ATTEMPT}.patch"
patch_path="$RUNNER_TEMP/$patch_name"
git_isolated read-tree "$BASE_SHA"
if [[ -f .git/info/exclude ]]; then
  mkdir -p "$isolated/info"
  list_empty_placeholders | sed -z '/[\r\n]/d; s/[][\\*? ]/\\&/g; s|^|/|' | tr '\0' '\n' >"$isolated/info/exclude"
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
  printf 'artifact-name=%s\nartifact-path=%s\n' "$patch_name" "$patch_path" >>"$GITHUB_OUTPUT"
fi
