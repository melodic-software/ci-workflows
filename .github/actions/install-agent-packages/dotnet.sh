#!/usr/bin/env bash
set -euo pipefail

agent="$(dirname "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")")"
export DOTNET_ROOT="$agent/sdk" NUGET_PACKAGES="$agent/packages"
export HOME="${TMPDIR:-/tmp}/dotnet-home"
unset XDG_CONFIG_HOME XDG_DATA_HOME
mkdir -p "$HOME"
export DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1
export MSBUILDDISABLENODEREUSE=1 UseSharedCompilation=false BuildInParallel=false
export EnableSourceControlManagerQueries=false NuGetAudit=false

refuse() {
  echo "This sandbox blocks the Unix sockets that \`dotnet $1\` needs. Use instead: $2" >&2
  exit 1
}

if [[ ${1:-} == test ]]; then
  folder=$PWD
  while [[ $folder != / && ! -f $folder/global.json ]]; do folder=$(dirname "$folder"); done
  ! grep -qs Microsoft.Testing.Platform "$folder/global.json" ||
    refuse test "dotnet run --project <test project> [-c <configuration>]"
fi

case ${1:-} in
  build | clean | msbuild | pack | publish | restore | test)
    set -- "$1" -m:1 "${@:2}"
    ;;
  format)
    [[ " $* " == *" --folder "* ]] || refuse format "dotnet format whitespace --folder <folder>"
    ;;
  *) ;;
esac
exec "$DOTNET_ROOT/dotnet" "$@"
