#!/usr/bin/env bash
set -euo pipefail

confirm_relative_path() {
  local name="$1" value="${2:-}"
  if [[ -z "${value//[[:space:]]/}" || "$value" == /* || "$value" == *\\* || "$value" == ".." || "$value" == ../* || "$value" == */.. || "$value" == */../* ]]; then
    echo "::error::$name must be a non-empty repository-relative path using forward slashes."
    exit 1
  fi
}

confirm_relative_path "working-directory" "${WORKING_DIRECTORY:-}"
confirm_relative_path "go-version-file" "${GO_VERSION_FILE:-}"
confirm_relative_path "config" "${CONFIG:-}"

if [[ ! -d "$WORKING_DIRECTORY" ]]; then
  echo "::error::working-directory is missing."
  exit 1
fi
if [[ ! -f "$GO_VERSION_FILE" || -L "$GO_VERSION_FILE" ]]; then
  echo "::error::go-version-file must be a regular reviewed file."
  exit 1
fi
config_path="$WORKING_DIRECTORY/$CONFIG"
if [[ ! -f "$config_path" || -L "$config_path" ]]; then
  echo "::error::config must be a regular Standards-managed file."
  exit 1
fi
if [[ ! -f "$WORKING_DIRECTORY/go.mod" || -L "$WORKING_DIRECTORY/go.mod" ]]; then
  echo "::error::working-directory must contain a regular go.mod."
  exit 1
fi
