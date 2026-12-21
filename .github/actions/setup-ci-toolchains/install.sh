#!/usr/bin/env bash
set -euo pipefail

plan_json="${INSTALL_PLAN_JSON:-}"
if [[ -z "$plan_json" ]]; then
  echo "::error::setup-ci-toolchains: INSTALL_PLAN_JSON is required" >&2
  exit 1
fi

output="${GITHUB_OUTPUT:-/dev/null}"
playwright_downloaded="false"
skip_playwright_save="true"

if [[ "${NPM_CACHE_HIT:-}" != "true" && -n "${NPM_MATCHED_KEY:-}" ]]; then
  echo "npm cache restored from prefix key '${NPM_MATCHED_KEY}'; refreshing lockfile dependencies."
fi
if [[ "${PIP_CACHE_HIT:-}" != "true" && -n "${PIP_MATCHED_KEY:-}" ]]; then
  echo "pip cache restored from prefix key '${PIP_MATCHED_KEY}'; refreshing requirements."
fi

mapfile -t npm_dirs < <(jq -r '.npmCiDirs // [] | .[]' <<<"$plan_json")
for dir in "${npm_dirs[@]}"; do
  [[ -n "$dir" ]] || continue
  if [[ "$dir" == "." ]]; then
    npm ci
  else
    npm ci --prefix "$dir"
  fi
done

mapfile -t pip_reqs < <(jq -r '.pipRequirements // [] | .[]' <<<"$plan_json")
if ((${#pip_reqs[@]} > 0)); then
  pip_args=(--user)
  if [[ "$(jq -r 'if .pipOnlyBinary == null then true else .pipOnlyBinary end' <<<"$plan_json")" == "true" ]]; then
    pip_args+=(--only-binary=:all:)
  fi
  if [[ "$(jq -r 'if .pipRequireHashes == null then true else .pipRequireHashes end' <<<"$plan_json")" == "true" ]]; then
    pip_args+=(--require-hashes)
  fi
  for req in "${pip_reqs[@]}"; do
    [[ -n "$req" ]] || continue
    pip_args+=(--requirement "$req")
  done
  python -m pip install "${pip_args[@]}"
fi

pw_enabled="$(jq -r '.playwrightEnabled // false' <<<"$plan_json")"
pw_installer="$(jq -r '.playwrightInstaller // "none"' <<<"$plan_json")"
pw_browser="$(jq -r '.playwrightBrowser // "chromium"' <<<"$plan_json")"
pw_only_shell="$(jq -r 'if .playwrightOnlyShell == null then true else .playwrightOnlyShell end' <<<"$plan_json")"

if [[ "$pw_enabled" == "true" && "$pw_installer" != "none" ]]; then
  if [[ "${PLAYWRIGHT_CACHE_HIT:-}" == "true" ]]; then
    echo "Playwright browser cache exact hit; skipping ${pw_browser} download."
  else
    if [[ -n "${PLAYWRIGHT_MATCHED_KEY:-}" ]]; then
      echo "Playwright cache partial prefix hit ('${PLAYWRIGHT_MATCHED_KEY}'); refreshing ${pw_browser} binaries."
    fi
    pw_flags=()
    if [[ "$pw_only_shell" == "true" ]]; then
      pw_flags+=(--only-shell)
    fi
    pw_flags+=("$pw_browser")
    if [[ "$pw_installer" == "node" ]]; then
      node node_modules/playwright/cli.js install "${pw_flags[@]}"
    elif [[ "$pw_installer" == "python" ]]; then
      python -m playwright install "${pw_flags[@]}"
    fi
    playwright_downloaded="true"
    skip_playwright_save="false"
  fi
elif [[ "$pw_enabled" == "true" && "${PLAYWRIGHT_CACHE_HIT:-}" != "true" ]]; then
  skip_playwright_save="false"
fi

if [[ "$(jq -r 'if .addLocalBin == null then true else .addLocalBin end' <<<"$plan_json")" == "true" && -n "${GITHUB_PATH:-}" ]]; then
  workspace="${GITHUB_WORKSPACE:-$PWD}"
  if [[ -d "${workspace}/node_modules/.bin" ]]; then
    printf '%s\n' "${workspace}/node_modules/.bin" >>"$GITHUB_PATH"
  fi
  printf '%s\n' "${HOME}/.local/bin" >>"$GITHUB_PATH"
fi

{
  printf 'playwright-downloaded=%s\n' "$playwright_downloaded"
  printf 'skip-playwright-save=%s\n' "$skip_playwright_save"
} >>"$output"
