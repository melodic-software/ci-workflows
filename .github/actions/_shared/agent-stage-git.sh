# shellcheck shell=bash

# The agent can write to .git, and git runs what it plants there:
# https://code.claude.com/docs/en/sandbox-reference
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
isolated="$(mktemp -d "${RUNNER_TEMP:?}/automation-git.XXXXXXXX")"
trap 'rm -rf -- "${isolated:?}"' EXIT
git init --quiet --bare --template= "$isolated"
mkdir -p "$isolated/objects/info"
printf '%s\n' "$PWD/.git/objects" >"$isolated/objects/info/alternates"

git_isolated() {
  git --git-dir="$isolated" --work-tree="$PWD" \
    -c core.bare=false -c core.hooksPath=/dev/null -c core.excludesFile=/dev/null \
    -c gc.auto=0 -c maintenance.auto=false "$@"
}
