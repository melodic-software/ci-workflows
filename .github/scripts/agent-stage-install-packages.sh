#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?}"

if [[ -f package-lock.json ]]; then
  folder=node_modules
  install=(npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error
    --fetch-timeout=30000 --fetch-retries=1 --registry=https://registry.npmjs.org/
    --allow-git=none --allow-remote=none --allow-file=none --allow-directory=none)
else
  echo "No supported lock file at the repository root, so no packages are installed."
  exit 0
fi
if [[ -e $folder || -L $folder ]]; then
  echo "The checkout already has $folder, so no packages are installed."
  exit 0
fi

home=$(mktemp -d "$RUNNER_TEMP/locked-packages.XXXXXXXX")
trap 'rm -rf "$home"' EXIT

writes_only_to_checkout_and_home=(bwrap --die-with-parent --ro-bind / / --dev-bind /dev /dev
  --bind "$PWD" "$PWD" --ro-bind "$PWD/.git" "$PWD/.git" --bind "$home" "$home")

before=$(git status --porcelain)
status=0
env -i PATH="$PATH" HOME="$home" TMPDIR="$home" timeout --kill-after=10 300 \
  "${writes_only_to_checkout_and_home[@]}" "${install[@]}" 2>"$home/errors" || status=$?
cat "$home/errors" >&2

if ((status != 0)); then
  reason="exit code $status: $(tr -s '[:space:]' ' ' <"$home/errors" | cut -c1-400)"
elif [[ $(git status --porcelain) != "$before" ]]; then
  reason="it changes files that git does not ignore. Add $folder/ to .gitignore"
else
  exit 0
fi
git clean -ffdxq -- ":(glob)**/$folder/**"
problem="The locked packages are not installed. ${install[0]} ${install[1]} failed: $reason"
mkdir -p .automation-context
printf '%s\n' "$problem" >>.automation-context/harness-problems.jsonl
echo "::error::$problem"
exit 1
