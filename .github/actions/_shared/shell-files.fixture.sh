# shellcheck shell=bash

shell_commands=(
  env-bash env-path env-split env-split-path env-split-joined env-split-long
  env-split-unset env-split-chdir env-assignment posix crlf dash
  directive directive-later
)
other_commands=(node-tool env-node zsh-tool late-shebang late-directive zsh-directive empty template.tmpl linked)

write_commands() {
  local directory="$1" name
  local -A contents=(
    ['env-bash']='#!/usr/bin/env bash'
    ['env-path']='#!/usr/bin/env /bin/bash'
    ['env-split']='#!/usr/bin/env -S bash -eu'
    ['env-split-path']='#!/usr/bin/env -S /bin/bash -e'
    ['env-split-joined']='#!/usr/bin/env -Sbash -e'
    ['env-split-long']='#!/usr/bin/env --split-string=bash -e'
    ['env-split-unset']='#!/usr/bin/env -S -u LC_ALL bash'
    ['env-split-chdir']='#!/usr/bin/env -S --chdir / bash'
    ['env-assignment']='#!/usr/bin/env -S LC_ALL=C bash'
    ['posix']='#!/bin/sh'
    ['crlf']=$'#!/bin/sh\r'
    ['dash']='#! /bin/dash -e'
    ['directive']='# shellcheck shell=bash'
    ['directive-later']='#shellcheck disable=SC2034 shell=sh'
    ['late-directive']=$'\n# shellcheck shell=bash'
    ['zsh-directive']='# shellcheck shell=zsh'
    ['node-tool']='#!/usr/bin/env node'
    ['env-node']='#!/usr/bin/env -S SHELL=/bin/bash node'
    ['zsh-tool']='#!/usr/bin/env zsh'
    ['late-shebang']=$'\n#!/bin/sh'
    ['empty']=''
    ['template.tmpl']='#!/bin/sh'
  )
  mkdir -p -- "$directory"
  for name in "${!contents[@]}"; do
    printf '%s\n' "${contents[$name]}" >"$directory/$name"
  done
  ln -s env-bash "$directory/linked"
}

assert_only_shell_commands() {
  local discovery="$1" directory="$2" name
  shift 2
  for name in "${shell_commands[@]}"; do
    assert_contains "$discovery finds the extensionless $name" "$directory/$name" "$@"
  done
  for name in "${other_commands[@]}"; do
    assert_not_contains "$discovery skips $name" "$directory/$name" "$@"
  done
}

assert_option_like_file_is_an_operand() {
  local name="$1" arg options_ended=false
  shift
  for arg in "$@"; do
    [[ "$arg" != -- ]] || options_ended=true
    if [[ "$arg" == "$name" && "$options_ended" == true ]]; then
      printf 'PASS: a tracked file named %s is passed as a file\n' "$name"
      return 0
    fi
  done
  printf 'FAIL: a tracked file named %s is passed as an option\n' "$name" >&2
  return 1
}

assert_unmatched_globs_warned() {
  local tool="$1" output="$2" expected actual
  shift 2
  expected="$(printf '%s\n' "$@")"
  actual="$(sed -n "s/^::warning::$tool: extra-globs entry '\(.*\)' matches no tracked file.*/\1/p" <<<"$output")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL: expected a warning for each of [%s], got [%s]\n' "$expected" "$actual" >&2
    return 1
  fi
  printf 'PASS: warned for %s unmatched extra-globs entries\n' "$#"
}
