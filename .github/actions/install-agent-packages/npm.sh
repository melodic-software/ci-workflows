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

limit=300
deadline=$((SECONDS + limit))
not_context=":(exclude).automation-context"
in_package_folders=(":(glob)**/$folder/**" "$not_context")

git ls-files -z -- ":(glob)**/package-lock.json" "$not_context" >"$home/lock-files" ||
  stop "git could not list the tracked package-lock.json files. Its error is in the log of this step."
mapfile -d '' -t lock_files <"$home/lock-files"
if [[ ${#lock_files[@]} -eq 0 ]]; then
  if [[ -f package-lock.json ]]; then
    lock_files=(package-lock.json)
  else
    exit 0
  fi
fi

lock_dirs=()
for lock_file in "${lock_files[@]}"; do
  [[ "$lock_file" != *"/node_modules/"* && "$lock_file" != "node_modules/"* ]] || continue
  lock_dirs+=("$(dirname -- "$lock_file")")
done
[[ ${#lock_dirs[@]} -gt 0 ]] || exit 0

install_dirs=()
skipped_excludes=()
for dir in "${lock_dirs[@]}"; do
  target_folder="$folder"
  [[ "$dir" == "." ]] || target_folder="$dir/$folder"
  if [[ -d $target_folder && ! -L $target_folder ]]; then
    echo "The checkout already has $target_folder, so no packages are installed."
    skipped_excludes+=(":(exclude)$target_folder" ":(exclude)$target_folder/**")
    continue
  fi
  install_dirs+=("$dir")
done

if [[ ${#install_dirs[@]} -eq 0 ]]; then
  exit 0
fi

links=$(git ls-files --stage -- ":(glob)**/$folder" "${in_package_folders[@]}" "${skipped_excludes[@]}" |
  sed -nE 's/^120000 [^\t]*\t//p')
[[ -z $links ]] || stop "The repository tracks links in $folder folders: $links"

eligible_dirs=()
for dir in "${install_dirs[@]}"; do
  lock_status=0
  lock_problem=$("${find_lock_problem[@]}" "$dir") || lock_status=$?
  if ((lock_status == 2)); then
    continue
  fi
  if ((lock_status != 0)) || [[ -n $lock_problem ]]; then
    stop "${lock_problem:-find-npm-lock-problem failed with exit code $lock_status for $dir}"
  fi
  eligible_dirs+=("$dir")
done
install_dirs=("${eligible_dirs[@]}")
[[ ${#install_dirs[@]} -gt 0 ]] || exit 0

: >"$home/empty"

install_one_dir() {
  local dir="$1"
  local target_folder="$folder"
  local abs_dir="$PWD"
  local dir_install=("${install[@]}")
  if [[ "$dir" != "." ]]; then
    target_folder="$dir/$folder"
    abs_dir="$PWD/$dir"
    dir_install+=(--workspaces=false)
  fi

  if [[ -e $target_folder || -L $target_folder ]]; then
    echo "The checkout already has $target_folder, so no packages are installed."
    return 0
  fi

  local in_checkout=(--bind "$PWD" "$PWD" --ro-bind "$PWD/.git" "$PWD/.git"
    --ro-bind-try "$PWD/.automation-context" "$PWD/.automation-context")
  local file cur="$dir" mask_dir
  while true; do
    mask_dir="$PWD"
    [[ "$cur" == "." ]] || mask_dir="$PWD/$cur"
    for file in "${hidden_from_install[@]}"; do
      [[ ! -e "$mask_dir/$file" ]] ||
        in_checkout+=(--ro-bind "$home/empty" "$mask_dir/$file")
    done
    [[ "$cur" == "." ]] && break
    cur="$(dirname -- "$cur")"
  done

  local left=$((deadline - SECONDS))
  ((left > 0)) || stop "${install[*]:0:2} failed: it took longer than $limit seconds. Run the job again"
  isolate "$left" "${in_checkout[@]}"

  local known_settings setting
  known_settings=$(cd "$abs_dir" && "${isolated[@]}" "${show_settings[@]}") || true
  for setting in "${settings[@]}"; do
    grep -qE "^$setting=(all|none|root)$" <<<"$known_settings" ||
      stop "This ${install[0]} does not know the setting $setting, so it could download from an address that the checkout names. Use the one that comes with the Node.js version in .node-version of ci-workflows."
  done

  left=$((deadline - SECONDS))
  ((left > 0)) || stop "${install[*]:0:2} failed: it took longer than $limit seconds. Run the job again"
  isolate "$left" "${in_checkout[@]}"

  local before after changed nested_repositories reason status=0
  local -a new_git=()
  before=$(git status --porcelain)
  find . -path ./.git -prune -o -name .git -prune -print0 | LC_ALL=C sort -z >"$home/before-git"
  (cd "$abs_dir" && "${isolated[@]}" "${dir_install[@]}") 2>"$home/errors" || status=$?
  cat "$home/errors" >&2

  find . -path ./.git -prune -o -name .git -prune -print0 | LC_ALL=C sort -z >"$home/after-git"
  mapfile -d '' -t new_git < <(LC_ALL=C comm -z -13 "$home/before-git" "$home/after-git")
  nested_repositories=""
  if ((${#new_git[@]} > 0)); then
    rm -rf -- "${new_git[@]}"
    printf -v nested_repositories '%q ' "${new_git[@]}"
    nested_repositories="${nested_repositories% }"
  fi
  if [[ -n $nested_repositories ]]; then
    reason="a package brings its own .git, and git would run commands from its configuration: $nested_repositories"
  elif ((status == 124)); then
    reason="it took longer than $limit seconds. Run the job again"
  elif ((status != 0)); then
    reason="exit code $status: $(<"$home/errors")"
  else
    after=$(git status --porcelain)
    [[ $after != "$before" ]] || return 0
    changed=$(diff <(echo "$before") <(echo "$after") | sed -nE 's/^[<>] //p') || true
    reason="it changes files that git tracks or does not ignore. Add $folder/ to .gitignore and track no files in it. $program_files Changed: $changed"
  fi
  git clean -ffdxq -- "${in_package_folders[@]}"
  git ls-files -z --modified -- . "$not_context" |
    git checkout-index -z --force --quiet --stdin
  stop "${install[*]:0:2} failed: $reason"
}

for dir in "${install_dirs[@]}"; do
  install_one_dir "$dir"
done
