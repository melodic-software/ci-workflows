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
    $problem = if ($env:STANDARDS) {
        "the repository has no $env:SETTINGS, and melodic-software/standards at " +
        "$(Split-Path -Path $env:STANDARDS -Leaf) has none either. Restore the file in " +
        "melodic-software/standards, or set the step's ``standards-ref`` input to a commit that has it."
    } else {
        "settings file not found: $settings. " +
        "Correct the path in the step's ``settings`` input, or remove that input to use the repository's " +
        "PSScriptAnalyzerSettings.psd1, or standards' when the repository has none."
    }
    Write-Output "::error::powershell: $problem Turning the check off is not a fix."
    exit 2
}

$paths = @($env:PATHS -split '\s+' | Where-Object { $_ })
$exclude = @($env:EXCLUDE -split '\s+' | Where-Object { $_ })
$failOnNoFiles = $env:FAIL_ON_NO_FILES -eq 'true'
$analysis = @{
    Path            = $paths
    Settings        = $settings
    ExcludePath     = $exclude
    Exclusion       = $env:EXCLUSIONS
    FailOnNoFiles   = $failOnNoFiles
    AnalyzerVersion = $env:REQUIRED
}
& (Join-Path $PSScriptRoot 'Invoke-Pssa.ps1') @analysis
exit $LASTEXITCODE
