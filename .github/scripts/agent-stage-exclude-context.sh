#!/usr/bin/env bash
set -euo pipefail

exclude="$(git rev-parse --git-path info/exclude)"
mkdir -p -- "$(dirname -- "$exclude")"
grep -Fqx '.automation-context/' "$exclude" 2>/dev/null || printf '.automation-context/\n' >>"$exclude"
