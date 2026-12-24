#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=isolation.sh
source "$here/isolation.sh"

[[ -n ${DOTNET_SDK_VERSION:-} ]] ||
  stop "There is no .NET SDK that fits global.json. Check that sdk.version there is a released version."
: "${DOTNET_ROOT:?}" "${GITHUB_PATH:?}"

limit=120
agent="$home/agent-dotnet"
mkdir -p "$agent/bin" "$agent/packages"
ln -s "$DOTNET_ROOT" "$agent/sdk"
install -m 755 "$here/dotnet.sh" "$agent/bin/dotnet"

lock_problem=$(node "$here/nuget-lock.mjs" write "$home/packages.csproj")
[[ -z $lock_problem ]] || stop "$lock_problem"

if [[ -f $home/packages.csproj ]]; then
  printf '{"sdk":{"version":"%s","rollForward":"disable"}}\n' "$DOTNET_SDK_VERSION" >"$home/global.json"
  isolate "$limit"
  status=0
  (cd "$home" && "${isolated[@]}" "$agent/bin/dotnet" restore packages.csproj \
    --configfile "$here/nuget.config") >"$home/log" 2>&1 || status=$?
  cat "$home/log"
  ((status != 124)) || stop "dotnet restore took longer than $limit seconds. Run the job again."
  ((status == 0)) ||
    stop "dotnet restore failed: exit code $status: $(grep -m1 -o 'error .*' "$home/log" || tail -n 3 "$home/log")"
  lock_problem=$(node "$here/nuget-lock.mjs" verify "$agent/packages")
  [[ -z $lock_problem ]] || stop "$lock_problem"
else
  echo "The repository tracks no packages.lock.json, so no NuGet packages are installed."
fi

mv -T "$agent" "$RUNNER_TEMP/agent-dotnet"
echo "$RUNNER_TEMP/agent-dotnet/bin" >>"$GITHUB_PATH"
