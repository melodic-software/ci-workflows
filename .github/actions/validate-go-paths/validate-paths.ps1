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

function Test-RegularFile {
    param([string] $Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $false
    }
    return $null -eq (Get-Item -LiteralPath $Path -Force).LinkTarget
}

Confirm-RelativePath -Name 'working-directory' -Value $env:WORKING_DIRECTORY
Confirm-RelativePath -Name 'go-version-file' -Value $env:GO_VERSION_FILE
Confirm-RelativePath -Name 'config' -Value $env:CONFIG

if (-not (Test-Path -LiteralPath $env:WORKING_DIRECTORY -PathType Container)) {
    throw 'working-directory is missing.'
}
if (-not (Test-RegularFile -Path $env:GO_VERSION_FILE)) {
    throw 'go-version-file must be a regular reviewed file.'
}
$config = Join-Path $env:WORKING_DIRECTORY $env:CONFIG
if (-not (Test-RegularFile -Path $config)) {
    throw 'config must be a regular Standards-managed file.'
}
$goMod = Join-Path $env:WORKING_DIRECTORY 'go.mod'
if (-not (Test-RegularFile -Path $goMod)) {
    throw 'working-directory must contain a regular go.mod.'
}
