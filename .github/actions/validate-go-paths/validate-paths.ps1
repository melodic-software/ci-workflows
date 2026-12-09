$ErrorActionPreference = 'Stop'

function Confirm-RelativePath {
    param(
        [string] $Name,
        [string] $Value
    )

    if ([string]::IsNullOrWhiteSpace($Value) -or
        [IO.Path]::IsPathRooted($Value) -or
        $Value.Contains('\') -or
        (($Value -split '/') -contains '..')) {
        throw "$Name must be a non-empty repository-relative path using forward slashes."
    }
}

Confirm-RelativePath -Name 'working-directory' -Value $env:WORKING_DIRECTORY
Confirm-RelativePath -Name 'go-version-file' -Value $env:GO_VERSION_FILE
Confirm-RelativePath -Name 'config' -Value $env:CONFIG

if (-not (Test-Path -LiteralPath $env:WORKING_DIRECTORY -PathType Container)) {
    throw 'working-directory is missing.'
}
if (-not (Test-Path -LiteralPath $env:GO_VERSION_FILE -PathType Leaf)) {
    throw 'go-version-file must be a regular reviewed file.'
}
$config = Join-Path $env:WORKING_DIRECTORY $env:CONFIG
if (-not (Test-Path -LiteralPath $config -PathType Leaf)) {
    throw 'config must be a regular Standards-managed file.'
}
$goMod = Join-Path $env:WORKING_DIRECTORY 'go.mod'
if (-not (Test-Path -LiteralPath $goMod -PathType Leaf)) {
    throw 'working-directory must contain a regular go.mod.'
}
