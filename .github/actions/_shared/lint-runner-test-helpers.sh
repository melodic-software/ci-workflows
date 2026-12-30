# shellcheck shell=bash

action_directory="$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
repository="$temporary_directory/repository with spaces"
fake_bin="$temporary_directory/bin"
captures="$temporary_directory/captures"
mkdir -p -- "$repository/empty" "$repository/nested" "$repository/raw" "$fake_bin" "$captures"
runner_defaults=()

set_runner_defaults() {
  runner_defaults=("$@")
}

reset_captures() {
  rm -f -- "${captures:?}"/*
}

run_action() {
  local expected_status="$1"
  shift
  local actual_status output
  reset_captures
  set +e
  output="$(
    cd "$repository"
    env \
      CAPTURE_DIR="$captures" \
      EXCLUDE='' \
      EXTRA_GLOBS='' \
      FAKE_STATUS=0 \
      FAKE_STATUS_MATCH='' \
      PATH="$fake_bin:$PATH" \
      PATHS='' \
      RUNNER_TEMP="${RUNNER_TEMP:-$temporary_directory}" \
      "${runner_defaults[@]}" \
      "$@" \
      bash "$action_directory/run.sh" 2>&1
  )"
  actual_status=$?
  set -e
  if [[ "$actual_status" != "$expected_status" ]]; then
    printf 'FAIL: expected status %s, got %s\n%s\n' "$expected_status" "$actual_status" "$output" >&2
    return 1
  fi
  ACTION_OUTPUT="$output"
}

run_without_tool() {
  local expected_status="$1" expected_output="$2"
  run_action "$expected_status" "${@:3}"
  [[ ! -e "$captures/1.args" ]]
  grep -F "$expected_output" <<<"$ACTION_OUTPUT" >/dev/null
}

assert_contains() {
  local name="$1" expected="$2"
  shift 2
  local actual
  for actual in "$@"; do
    [[ "$actual" != "$expected" ]] || {
      printf 'PASS: %s\n' "$name"
      return 0
    }
  done
  printf 'FAIL: %s did not contain %q\n' "$name" "$expected" >&2
  return 1
}

assert_not_contains() {
  local name="$1" unexpected="$2"
  shift 2
  local actual
  for actual in "$@"; do
    [[ "$actual" != "$unexpected" ]] || {
      printf 'FAIL: %s unexpectedly contained %q\n' "$name" "$unexpected" >&2
      return 1
    }
  done
  printf 'PASS: %s\n' "$name"
}
