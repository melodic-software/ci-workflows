#Requires -Version 7.4
<#
.SYNOPSIS
    Ensure the exact pinned PSScriptAnalyzer version is installed and importable.

.DESCRIPTION
    Checks whether PSScriptAnalyzer at the requested exact version is already
    available. Installs it into the CurrentUser scope via Install-Module (with
    Install-PSResource fallback) when missing, then imports the exact version.

.PARAMETER AnalyzerVersion
    Required exact PSScriptAnalyzer version string.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$AnalyzerVersion
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$have = Get-Module -ListAvailable PSScriptAnalyzer |
    Where-Object { $_.Version -eq [version]$AnalyzerVersion }
if (-not $have) {
    try {
        $module = @{
            Name               = 'PSScriptAnalyzer'
            RequiredVersion    = $AnalyzerVersion
            Scope              = 'CurrentUser'
            Force              = $true
            SkipPublisherCheck = $true
            ErrorAction        = 'Stop'
        }
        Install-Module @module
    } catch {
        $resource = @{
            Name            = 'PSScriptAnalyzer'
            Version         = $AnalyzerVersion
            Scope           = 'CurrentUser'
            TrustRepository = $true
            Reinstall       = $true
            ErrorAction     = 'Stop'
        }
        Install-PSResource @resource
    }
}
Import-Module PSScriptAnalyzer -RequiredVersion $AnalyzerVersion -ErrorAction Stop
Write-Output "PSScriptAnalyzer $((Get-Module PSScriptAnalyzer).Version) on pwsh $($PSVersionTable.PSVersion)"
