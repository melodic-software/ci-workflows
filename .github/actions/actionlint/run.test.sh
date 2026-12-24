#!/usr/bin/env bash
set -euo pipefail

run="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/run.sh"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin" "$work/repo/.github/actions/example"
printf '#!/usr/bin/env bash\nexit "$ACTIONLINT_STATUS"\n' >"$work/bin/actionlint"
chmod +x "$work/bin/actionlint"
cd -- "$work/repo"
git init -q
touch .github/actionlint.yaml
unset RUNNER_TEMP EVENT_NAME OPTIONS_JSON BASE_SETTINGS
export PATH="$work/bin:$PATH"

expect() {
  local result="$1" actionlint_status="$2" step="$3" paths="$4" output actual=pass
  printf 'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: %s\n' "$step" >.github/actions/example/action.yml
  git add .
  output="$(ACTIONLINT_STATUS="$actionlint_status" PATHS="$paths" bash "$run" 2>&1)" || actual=fail
  if [[ "$actual" != "$result" ]]; then
    printf '%s\nExpected %s with actionlint status %s, step "%s" and paths "%s".\n' \
      "$output" "$result" "$actionlint_status" "$step" "$paths" >&2
    exit 1
  fi
}

expect pass 0 'echo ok' ''
expect fail 0 "ls \$FOO" ''
expect fail 1 'echo ok' ''
expect pass 0 "ls \$FOO" .github/workflows/example.yml
