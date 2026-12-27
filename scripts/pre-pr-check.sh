#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

base_ref=""
if git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
  base_ref="$(git merge-base HEAD origin/main 2>/dev/null || true)"
elif git rev-parse --verify --quiet main >/dev/null 2>&1; then
  base_ref="$(git merge-base HEAD main 2>/dev/null || true)"
fi
if [[ -z "$base_ref" ]]; then
  echo "pre-pr-check: could not resolve base ref (origin/main or main); checking working tree changes only" >&2
fi

mapfile -t changed_files < <(
  {
    if [[ -n "$base_ref" ]]; then
      git diff --name-only --diff-filter=ACMR "$base_ref"...HEAD 2>/dev/null || true
    fi
    git diff --name-only --diff-filter=ACMR HEAD 2>/dev/null || true
    git diff --cached --name-only --diff-filter=ACMR 2>/dev/null || true
    git ls-files --others --exclude-standard 2>/dev/null || true
  } | sort -u
)

npm_dependent_tests=(
  .github/scripts/check-graphql-operations.test.cjs
  .github/scripts/empirical-pr-pipeline.test.cjs
)

json_files=()
script_tests=()
for file in "${changed_files[@]}"; do
  [[ -f "$file" ]] || continue
  case "$file" in
    *.json)
      json_files+=("$file")
      ;;
    *)
      ;;
  esac
  if [[ "$file" == .github/scripts/*.test.cjs ]]; then
    needs_npm=false
    for dep in "${npm_dependent_tests[@]}"; do
      if [[ "$file" == "$dep" ]]; then
        needs_npm=true
        break
      fi
    done
    if [[ -d "$repo_root/node_modules" || "$needs_npm" == false ]]; then
      script_tests+=("$file")
    else
      echo "pre-pr-check: skipped $file (node_modules absent; run 'npm ci --ignore-scripts' locally to include it)" >&2
    fi
  elif [[ "$file" == .github/scripts/*.test.mjs || "$file" == .github/scripts/*.test.ts || "$file" == .github/actions/*.test.cjs || "$file" == .github/actions/*.test.mjs || "$file" == .github/actions/*.test.ts ]]; then
    if [[ -d "$repo_root/node_modules" ]]; then
      script_tests+=("$file")
    else
      echo "pre-pr-check: skipped $file (node_modules absent; run 'npm ci --ignore-scripts' locally to include it)" >&2
    fi
  fi
  if [[ "$file" == *.sh || "$file" == *.bash ]]; then
    first_line="$(head -n 1 "$file" 2>/dev/null || true)"
    if [[ "$first_line" == "#!"* && ! -x "$file" ]]; then
      echo "pre-pr-check: executable bit missing on $file" >&2
      exit 1
    fi
  fi
done

if ((${#json_files[@]} > 0)); then
  node -e '
const fs = require("node:fs");
for (const file of process.argv.slice(1)) {
  JSON.parse(fs.readFileSync(file, "utf8"));
}
' "${json_files[@]}"
fi

core_tests=(
  .github/scripts/actions-lock.test.cjs
  .github/scripts/repo-invariants.test.cjs
  .github/scripts/workflow-yaml.test.cjs
  .github/scripts/automation-ops.test.cjs
)
for test_file in "${core_tests[@]}"; do
  [[ -f "$test_file" ]] || continue
  seen=false
  for existing in "${script_tests[@]}"; do
    if [[ "$existing" == "$test_file" ]]; then
      seen=true
      break
    fi
  done
  if [[ "$seen" == false ]]; then
    script_tests+=("$test_file")
  fi
done

resolve_test_concurrency() {
  local raw="${NODE_TEST_CONCURRENCY:-}"
  if [[ -n "$raw" ]]; then
    if [[ "$raw" =~ ^[1-9][0-9]*$ ]]; then
      test_concurrency="$raw"
      return 0
    fi
    echo "pre-pr-check: invalid NODE_TEST_CONCURRENCY='$raw' (expected a positive integer)" >&2
    return 1
  fi
  local cpus
  cpus="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
  if [[ ! "$cpus" =~ ^[1-9][0-9]*$ ]]; then
    cpus=1
  fi
  if ((cpus > 4)); then
    cpus=4
  fi
  test_concurrency="$cpus"
}

if ((${#script_tests[@]} > 0)); then
  test_concurrency=4
  resolve_test_concurrency
  node --test --test-concurrency="$test_concurrency" "${script_tests[@]}"
fi

if [[ -d "$repo_root/packages/automation-core/node_modules" || -d "$repo_root/node_modules" ]]; then
  npm --prefix packages/automation-core run verify
else
  echo "pre-pr-check: skipped packages/automation-core verify (node_modules absent; run 'npm ci --ignore-scripts' locally to include it)" >&2
fi
