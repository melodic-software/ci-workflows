#!/usr/bin/env bash
set -euo pipefail

inventory="images/inventory.json"
[[ -f "$inventory" ]] || {
  echo "::error::Missing container inventory at ${inventory}" >&2
  exit 1
}

mapfile -t actual < <(find images -name 'Dockerfile*' -type f | LC_ALL=C sort)
mapfile -t declared < <(jq -r '.images[].dockerfile' "$inventory" | LC_ALL=C sort)

if [[ "${#actual[@]}" -eq 0 ]]; then
  echo "::error::No Dockerfiles found under images/" >&2
  exit 1
fi

if [[ "$(printf '%s\n' "${actual[@]}")" != "$(printf '%s\n' "${declared[@]}")" ]]; then
  echo "::error::images/inventory.json is out of sync with Dockerfiles under images/" >&2
  diff -u <(printf '%s\n' "${declared[@]}") <(printf '%s\n' "${actual[@]}") || true
  exit 1
fi

expected_frontend="$(jq -r '.frontend' "$inventory")"
while IFS=$'\t' read -r name dockerfile context; do
  [[ -f "$dockerfile" ]] || {
    echo "::error::Declared Dockerfile missing: ${dockerfile}" >&2
    exit 1
  }
  first_line="$(head -n 1 "$dockerfile")"
  if [[ "$first_line" != "# syntax=${expected_frontend}" ]]; then
    echo "::error::${dockerfile} must pin frontend '# syntax=${expected_frontend}'" >&2
    exit 1
  fi
  if ! grep -Eq '^FROM[[:space:]]+[^[:space:]]+@sha256:[0-9a-f]{64}$' "$dockerfile"; then
    echo "::error::${dockerfile} must pin its FROM base image by immutable @sha256 digest" >&2
    exit 1
  fi
  echo "Running Docker Build checks for ${name} (${dockerfile}, context=${context})"
  docker buildx build --check --file "$dockerfile" "$context"
done < <(jq -r '.images[] | [.name, .dockerfile, .context] | @tsv' "$inventory")
