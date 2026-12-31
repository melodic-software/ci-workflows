#!/usr/bin/env bash
set -euo pipefail

agent="$(dirname "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")")"
export GOMODCACHE="${TMPDIR:-/tmp}/go-mod" GOTOOLCHAIN=local GOSUMDB=sum.golang.org
export GOPROXY="file://$agent/download,https://proxy.golang.org"
export GOFLAGS="${GOFLAGS:+$GOFLAGS }-modcacherw"
exec "$agent/go" "$@"
