# shellcheck shell=bash

shell_commands=(env-bash env-path env-split env-split-path env-assignment posix crlf dash)
other_commands=(node-tool env-node zsh-tool late-shebang empty template.tmpl linked)

write_commands() {
  local directory="$1" name
  local -A contents=(
    ['env-bash']='#!/usr/bin/env bash'
    ['env-path']='#!/usr/bin/env /bin/bash'
    ['env-split']='#!/usr/bin/env -S bash -eu'
    ['env-split-path']='#!/usr/bin/env -S /bin/bash -e'
    ['env-assignment']='#!/usr/bin/env -S LC_ALL=C bash'
    ['posix']='#!/bin/sh'
    ['crlf']=$'#!/bin/sh\r'
    ['dash']='#! /bin/dash -e'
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
