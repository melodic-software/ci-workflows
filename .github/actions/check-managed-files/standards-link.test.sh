#!/usr/bin/env bash
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_COUNT HEAD_TREE CHANGED_PATHS_FILE SUBJECT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

if [[ -z ${REAL_STANDARDS_ROOT:-} ]]; then
  echo "REAL_STANDARDS_ROOT unset: skipped the link to standards cases."
  exit 0
fi

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

link_file=docs/conventions/source-control.yaml
link='standards_repository: melodic-software/standards'
repository="$tmp/repository"
failures=0

commit() {
  git -C "$repository" add -A
  git -C "$repository" -c user.name=t -c user.email=t@example.invalid commit -q -m "$1"
}

git -c init.defaultBranch=main init -q "$repository"
mkdir -p "$repository/docs/conventions" "$repository/other"
printf '# The link follows.\nconvention: conventional\n%s\n' "$link" >"$repository/$link_file"
printf 'x\n' >"$repository/app.txt"
commit base
base="$(git -C "$repository" rev-parse HEAD)"

expect() {
  local want="$1" target="$2" name="$3" status=0
  commit "$name"
  (
    cd "$repository"
    REPOSITORY="$target" BASE_REF="$base" HEAD_REF=HEAD STANDARDS_ROOT="$REAL_STANDARDS_ROOT" \
      bash "$action_directory/run.sh"
  ) >"$tmp/log" 2>&1 || status=$?
  if [[ "$status" != "$want" ]] ||
    { [[ "$want" == 1 ]] && ! grep -q "Fix: keep the line" "$tmp/log"; }; then
    echo "FAIL: $target: $name: exit $status, want $want ($(<"$tmp/log"))"
    failures=$((failures + 1))
  fi
  git -C "$repository" reset -q --hard "$base"
  git -C "$repository" clean -qfd
  mkdir -p "$repository/other"
}

write_link() { printf '%b\n' "$1" >"$repository/$link_file"; }

write_pointer() {
  {
    echo '<!-- BEGIN GENERATED: convention-home -->'
    echo "The home is \`$1\`."
    echo '<!-- END GENERATED: convention-home -->'
  } >"$repository/$2"
}

mapfile -t targets < <(jq -r '.targets | keys[]' "$REAL_STANDARDS_ROOT/distribution/dest-paths.json")
((${#targets[@]} > 0)) || {
  echo "FAIL: dest-paths.json in standards lists no sync target"
  exit 1
}

for target in "${targets[@]}"; do
  rm -- "$repository/$link_file"
  expect 1 "$target" "removing the file"

  write_link 'convention: conventional'
  expect 1 "$target" "removing the line"

  write_link 'standards_repository: someone-else/standards'
  expect 1 "$target" "naming another repository"

  write_link "convention: other\n$link # shared"
  expect 0 "$target" "changing another line"
done

target="${targets[0]}"
for text in "# $link" "nested:\n  $link" 'standards_repository: none' "${link}-fork" "\"standards_repository\": x\n$link" \
  "$link\nstandards_repository: none" 'standards_repository: Melodic-Software/Standards'; do
  write_link "$text"
  expect 1 "$target" "writing: $text"
done

git -C "$repository" mv "$link_file" other/source-control.yaml
expect 1 "$target" "moving the file"

git -C "$repository" mv "$link_file" docs/conventions/shared.yaml
ln -s shared.yaml "$repository/$link_file"
expect 1 "$target" "replacing the file with a link to another file"

printf 'x\n' >"$repository/other/readme.txt"
write_pointer other AGENTS.md
expect 1 "$target" "pointing the convention home at a folder without the file"

printf '%s\n' "$link" >"$repository/other/source-control.yaml"
write_pointer other AGENTS.md
expect 0 "$target" "pointing the convention home at a folder with the line"

printf '%s\n' "$link" >"$repository/other/source-control.yaml"
write_pointer other AGENTS.md
write_link 'standards_repository: none'
expect 1 "$target" "moving the convention home and changing the line in docs/conventions"

git -C "$repository" mv "$link_file" other/source-control.yaml
write_pointer other AGENTS.md
expect 1 "$target" "moving the convention home together with the file"

git -C "$repository" mv docs/conventions other/conventions
ln -s ../other/conventions "$repository/docs/conventions"
expect 1 "$target" "replacing the folder with a link to another folder"

write_pointer other other/guide.md
ln -s other/guide.md "$repository/AGENTS.md"
expect 1 "$target" "linking the instructions to a file outside the root"

printf '# Guide\n' >"$repository/AGENTS.md"
ln -s AGENTS.md "$repository/CLAUDE.md"
expect 0 "$target" "linking CLAUDE.md to AGENTS.md"

write_pointer missing CLAUDE.md
expect 1 "$target" "pointing the convention home at a missing folder"

printf '# Guide\n' >"$repository/AGENTS.md"
expect 0 "$target" "adding instructions without a pointer"

printf 'y\n' >"$repository/app.txt"
expect 0 "$target" "a change elsewhere"

rm -- "$repository/$link_file"
expect 0 melodic-software/standards "removing the file in the source repository"

rm -- "$repository/$link_file"
expect 0 someone-else/project "removing the file under another owner"

((failures == 0)) || {
  echo "$failures link to standards case(s) failed"
  exit 1
}
echo "All link to standards cases passed for ${#targets[@]} sync targets."
