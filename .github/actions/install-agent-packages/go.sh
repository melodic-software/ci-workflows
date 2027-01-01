#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=isolation.sh
source "$here/isolation.sh"

limit=180
deadline=$((SECONDS + limit))
not_context=":(exclude).automation-context"

command -v go >/dev/null 2>&1 ||
  stop "go is not available on PATH to download locked Go modules."

git ls-files -z -- ":(glob)**/go.sum" "$not_context" >"$home/sum-files" ||
  stop "git could not list the tracked go.sum files. Its error is in the log of this step."
mapfile -d '' -t sum_files <"$home/sum-files"
if [[ ${#sum_files[@]} -eq 0 ]]; then
  exit 0
fi

agent="$RUNNER_TEMP/agent-go"
mkdir -p "$home/mod" "$home/gopath"
repo_real="$(realpath -- "$PWD")"

check_path_safe() {
  local rel="$1"
  local cur="." part
  IFS='/' read -r -a parts <<<"$rel"
  for part in "${parts[@]}"; do
    [[ -n "$part" && "$part" != "." ]] || continue
    cur="${cur%/}/$part"
    cur="${cur#./}"
    if [[ -L "$cur" ]]; then
      stop "$rel is reached through a link"
    fi
  done
}

validate_replace_targets() {
  local mod_file="$1"
  local mod_dir="$2"
  local line target resolved rel target_mod
  while IFS= read -r line; do
    if [[ "$line" == *'`'* || "$line" == *'"'* || "$line" == *\\* ]]; then
      stop "$mod_file contains a quoted or escaped replace directive"
    fi
    line="${line%%//*}"
    [[ "$line" == *"=>"* ]] || continue
    target="${line#*=>}"
    target="${target#"${target%%[![:space:]]*}"}"
    target="${target%%[[:space:]]*}"
    [[ -n "$target" ]] || continue
    if [[ "$target" == /* || "$target" == ~* ]]; then
      stop "$mod_file contains a replace directive pointing to an external path: $target"
    fi
    if [[ "$target" == .* ]]; then
      resolved="$(realpath -m -- "$mod_dir/$target")"
      if [[ "$resolved" != "$repo_real" && "$resolved" != "$repo_real/"* ]]; then
        stop "$mod_file contains a replace directive pointing outside the repository: $target"
      fi
      rel="${resolved#"$repo_real"}"
      rel="${rel#/}"
      if [[ -n "$rel" ]]; then
        check_path_safe "$rel"
      fi
      target_mod="$resolved/go.mod"
      if [[ -L "$target_mod" || ! -f "$target_mod" ]]; then
        stop "$mod_file replace target $target does not point to a regular go.mod file"
      fi
    fi
  done < <(grep -E '=>' "$mod_file" || true)
}

for sum_file in "${sum_files[@]}"; do
  check_path_safe "$sum_file"
  dir="$(dirname -- "$sum_file")"
  mod_file="go.mod"
  abs_dir="$PWD"
  if [[ "$dir" != "." ]]; then
    mod_file="$dir/go.mod"
    abs_dir="$PWD/$dir"
  fi
  [[ -f "$mod_file" && ! -L "$mod_file" ]] || stop "$mod_file is missing or not a regular file"
  validate_replace_targets "$mod_file" "$abs_dir"

  left=$((deadline - SECONDS))
  ((left > 0)) || stop "go mod download took longer than $limit seconds for $mod_file. Run the job again."
  isolate "$left" --bind "$home/mod" "$home/mod" --bind "$home/gopath" "$home/gopath"
  status=0
  (
    cd "$abs_dir" &&
      "${isolated[@]}" env \
        GOPATH="$home/gopath" \
        GOMODCACHE="$home/mod" \
        GOPROXY="https://proxy.golang.org" \
        GOSUMDB="sum.golang.org" \
        GOTOOLCHAIN="local" \
        GOFLAGS="-modcacherw" \
        GOWORK="off" \
        go mod download
  ) >"$home/log" 2>&1 || status=$?
  cat "$home/log"
  ((status != 124)) || stop "go mod download took longer than $limit seconds for $mod_file. Run the job again."
  ((status == 0)) || stop "go mod download failed for $mod_file: exit code $status: $(tail -n 3 "$home/log")"
done

delete_lists_that_hide_newer_versions() {
  find "$1" -path '*/@v/list' -delete
}

mkdir -p "$agent/bin" "$home/mod/cache/download"
delete_lists_that_hide_newer_versions "$home/mod/cache/download"
rm -rf "$agent/download"
mv -T "$home/mod/cache/download" "$agent/download"
ln -sfn "$(command -v go)" "$agent/go"
install -m 755 "$here/go-command.sh" "$agent/bin/go"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$agent/bin" >>"$GITHUB_PATH"
fi
