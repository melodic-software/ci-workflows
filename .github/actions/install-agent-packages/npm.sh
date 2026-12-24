#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=isolation.sh
source "$here/isolation.sh"

folder=node_modules
find_lock_problem=(node "$here/find-npm-lock-problem.mjs")
settings=(allow-git allow-remote allow-file allow-directory)
show_settings=(npm config get --workspaces=false "${settings[@]}")
install=(npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error
  --fetch-timeout=30000 --fetch-retries=1 --registry=https://registry.npmjs.org/
  --allow-git=none --allow-remote=none --allow-file=none --allow-directory=none)
hidden_from_install=(.npmrc npm-shrinkwrap.json)
program_files="Commit the bin files of workspaces as executable and with LF line ends, as npm makes them."
if [[ -e $folder || -L $folder ]]; then
  echo "The checkout already has $folder, so no packages are installed."
  exit 0
fi

limit=300
not_context=":(exclude).automation-context"
in_package_folders=(":(glob)**/$folder/**" "$not_context")

links=$(git ls-files --stage -- ":(glob)**/$folder" "${in_package_folders[@]}" |
  sed -nE 's/^120000 [^\t]*\t//p')
[[ -z $links ]] || stop "The repository tracks links in $folder folders: $links"
lock_problem=$("${find_lock_problem[@]}")
[[ -z $lock_problem ]] || stop "$lock_problem"

: >"$home/empty"
in_checkout=(--bind "$PWD" "$PWD" --ro-bind "$PWD/.git" "$PWD/.git"
  --ro-bind-try "$PWD/.automation-context" "$PWD/.automation-context")
for file in "${hidden_from_install[@]}"; do
  [[ ! -e $file ]] ||
    in_checkout+=(--ro-bind "$home/empty" "$PWD/$file")
done
isolate "$limit" "${in_checkout[@]}"

known_settings=$("${isolated[@]}" "${show_settings[@]}") || true
for setting in "${settings[@]}"; do
  grep -qE "^$setting=(all|none|root)$" <<<"$known_settings" ||
    stop "This ${install[0]} does not know the setting $setting, so it could download from an address that the checkout names. Use the one that comes with the Node.js version in .node-version of ci-workflows."
done

before=$(git status --porcelain)
status=0
"${isolated[@]}" "${install[@]}" 2>"$home/errors" || status=$?
cat "$home/errors" >&2

nested_repositories=$(find . -path ./.git -prune -o -name .git -prune -print -exec rm -rf {} +)
if [[ -n $nested_repositories ]]; then
  reason="a package brings its own .git, and git would run commands from its configuration: $nested_repositories"
elif ((status == 124)); then
  reason="it took longer than $limit seconds. Run the job again"
elif ((status != 0)); then
  reason="exit code $status: $(<"$home/errors")"
else
  after=$(git status --porcelain)
  [[ $after != "$before" ]] || exit 0
  changed=$(diff <(echo "$before") <(echo "$after") | sed -nE 's/^[<>] //p') || true
  reason="it changes files that git tracks or does not ignore. Add $folder/ to .gitignore and track no files in it. $program_files Changed: $changed"
fi
git clean -ffdxq -- "${in_package_folders[@]}"
git ls-files -z --modified -- . "$not_context" |
  git checkout-index -z --force --quiet --stdin
stop "${install[*]:0:2} failed: $reason"
