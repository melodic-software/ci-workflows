#!/usr/bin/env bash
set -euo pipefail

# Why: a self-hosted runner keeps the checkout of the job before.
cd -- "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

# Why: later steps read HEAD and .git/info/exclude.
git init --quiet --template=
git -c user.name=automation -c user.email=automation@localhost -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null commit --quiet --allow-empty --message "Empty workspace"
