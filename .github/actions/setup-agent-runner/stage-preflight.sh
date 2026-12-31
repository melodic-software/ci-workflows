#!/usr/bin/env bash
set -euo pipefail

[[ "$(jq -r '.["export-patch"] | tostring' <<<"${OPTIONS_JSON:-{\}}")" == true ]] || exit 0

: "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# Why: the agent cannot read the runner's temporary folder when outside reads are blocked.
tools_dir="${PREFLIGHT_TOOLS_DIR:-/opt/gh-preflight}"

GITHUB_PATH=/dev/null timeout --kill-after=5 "${PREFLIGHT_TIME_LIMIT:-30}" bash "$here/../pr-require-checks/check-contract/install-gh-preflight.sh"
sudo install -D -m 0755 -- "${RUNNER_TEMP%/}/ci-workflows/bin/gh-preflight" "$tools_dir/libexec/gh-preflight"

# Why: the agent's environment passes no new variable through, so the command names the rules itself.
sudo install -D -m 0755 /dev/stdin "$tools_dir/bin/gh-preflight" <<EOF
#!/usr/bin/env bash
export GH_PREFLIGHT_PROVIDERS="\${STANDARDS_DIR:?}/components/preflight-providers/manifest.json"
exec '$tools_dir/libexec/gh-preflight' "\$@"
EOF
printf '%s\n' "$tools_dir/bin" >>"$GITHUB_PATH"
