#Requires -Version 7.4
<#
.SYNOPSIS
    Validate settings and invoke Invoke-Pssa.ps1 from composite action environment variables.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $env:SETTINGS -PathType Leaf)) {
    Write-Output "::error::powershell: settings file not found: $($env:SETTINGS)"
    exit 2
}

$paths = @($env:PATHS -split '\s+' | Where-Object { $_ })
$exclude = @($env:EXCLUDE -split '\s+' | Where-Object { $_ })
$failOnNoFiles = $env:FAIL_ON_NO_FILES -eq 'true'
$analysis = @{
    Path            = $paths
    Settings        = $env:SETTINGS
    ExcludePath     = $exclude
    FailOnNoFiles   = $failOnNoFiles
    AnalyzerVersion = $env:REQUIRED
}
& (Join-Path $PSScriptRoot 'Invoke-Pssa.ps1') @analysis
exit $LASTEXITCODE
