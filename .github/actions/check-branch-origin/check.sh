#!/usr/bin/env bash
set -euo pipefail

: "${PR_HEAD_REF?}"

normalized="${PR_HEAD_REF#refs/heads/}"
lowered="${normalized,,}"
if [[ -z "$lowered" || "$lowered" == gh-readonly-queue || "$lowered" == gh-readonly-queue/* ]]; then
  echo "::error::pull requests from reserved merge-queue branch namespace 'gh-readonly-queue/' (or missing head ref) are disallowed. Fix: push the commits to a branch with another name and open the pull request from it. Not a fix: another spelling of gh-readonly-queue."
  exit 1
fi
