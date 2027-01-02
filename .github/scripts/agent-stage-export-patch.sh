#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR
set -euo pipefail
shopt -s inherit_errexit

: "${GITHUB_OUTPUT?}" "${RUNNER_TEMP?}" "${STAGE?}" "${LEG_ID?}" "${GITHUB_RUN_ATTEMPT?}" "${BASE_SHA?}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../actions/_shared/workflow-command.sh
source "$SCRIPT_DIR/../actions/_shared/workflow-command.sh"
rm -rf .automation-context

# shellcheck source=../actions/_shared/agent-stage-git.sh
source "$SCRIPT_DIR/../actions/_shared/agent-stage-git.sh"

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

patch_name="automation-patch-${STAGE}-${LEG_ID}-${GITHUB_RUN_ATTEMPT}.patch"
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
if [[ -n "${SETUP_OUTPUTS:-}" ]]; then
  git_isolated update-index -z --force-remove --stdin <"$SETUP_OUTPUTS"
fi
git_isolated diff --cached --binary "$BASE_SHA" >"$patch_path"
if [[ -s "$patch_path" ]]; then
  git config --file "$isolated/config" core.bare false
  git_isolated update-ref --no-deref HEAD "$BASE_SHA"
  mkdir "$isolated/scan-tools"
  rejection_file="$isolated/rejection"
  if ! GIT_DIR="$isolated" GIT_WORK_TREE="$PWD" SCAN_TOOLS_DIR="$isolated/scan-tools" SCAN_REJECTION_FILE="$rejection_file" \
    node "$SCRIPT_DIR/agent-stage-scan-patch.mjs"; then
    rm -f -- "$patch_path"
    [[ -s "$rejection_file" ]] ||
      printf 'content scan did not run: it stopped without a result. Fix: read the log of the job of the agent, then start the run again.' >"$rejection_file"
    printf 'patch-kind=rejected\npatch-rejected-reason=%s\n' "$(<"$rejection_file")" >>"$GITHUB_OUTPUT"
    exit 0
  fi
  if [[ -s "$rejection_file" ]]; then
    git_isolated diff --cached --binary "$BASE_SHA" >"$patch_path"
    printf 'patch-rejected-reason=%s\n' "$(<"$rejection_file")" >>"$GITHUB_OUTPUT"
  fi
fi
if [[ -s "$patch_path" ]]; then
  patch_kind="final"
  if [[ "${STAGE_OUTCOME:-success}" != "success" ]]; then
    patch_kind="checkpoint"
  fi
  printf 'artifact-name=%s\nartifact-path=%s\npatch-kind=%s\n' "$patch_name" "$patch_path" "$patch_kind" >>"$GITHUB_OUTPUT"
else
  printf 'patch-kind=none\n' >>"$GITHUB_OUTPUT"
fi
