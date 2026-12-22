#Requires -Version 7.4
<#
.SYNOPSIS
    Validate settings and invoke Invoke-Pssa.ps1 from composite action environment variables.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$settings = $env:STANDARDS ? (Join-Path $env:STANDARDS $env:SETTINGS) : $env:SETTINGS
if (-not (Test-Path -LiteralPath $settings -PathType Leaf)) {
    Write-Output ("::error::powershell: settings file not found: $settings. " +
        "Correct the path in the step's ``settings`` input, or remove that input to use the repository's " +
        "PSScriptAnalyzerSettings.psd1, or standards' when the repository has none. " +
        'Turning the check off is not a fix.')
    exit 2
}

$paths = @($env:PATHS -split '\s+' | Where-Object { $_ })
$exclude = @($env:EXCLUDE -split '\s+' | Where-Object { $_ })
$failOnNoFiles = $env:FAIL_ON_NO_FILES -eq 'true'
$analysis = @{
    Path            = $paths
    Settings        = $settings
    ExcludePath     = $exclude
    FailOnNoFiles   = $failOnNoFiles
    AnalyzerVersion = $env:REQUIRED
}
& (Join-Path $PSScriptRoot 'Invoke-Pssa.ps1') @analysis
exit $LASTEXITCODE
