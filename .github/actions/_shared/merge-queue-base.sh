# shellcheck shell=bash

print_unmerged_queue_base() {
  local target_branch="${1#refs/heads/}" entry_ahead="$2" remote="${3:-origin}" head base
  head="$(git rev-parse --verify --quiet HEAD)" || return 0
  base="$(git merge-base "refs/remotes/$remote/$target_branch" "$head" 2>/dev/null)" || return 0
  if [[ "$base" == "$head" ]]; then
    [[ "$entry_ahead" =~ ^[0-9a-f]{40}$ && "$entry_ahead" != "$head" ]] || return 0
    git merge-base --is-ancestor "$entry_ahead" "$head" 2>/dev/null || return 0
    base="$entry_ahead"
  fi
  printf '%s\n' "$base"
}
