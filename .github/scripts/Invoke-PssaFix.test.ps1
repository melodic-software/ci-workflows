#Requires -Version 7.6
[CmdletBinding()]
param()

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')
$runner = Join-Path $root '.github/actions/psscriptanalyzer/Invoke-Pssa.ps1'
$scratch = Join-Path ([System.IO.Path]::GetTempPath()) "pssa-fix-$([guid]::NewGuid())"
$utf8 = [System.Text.UTF8Encoding]::new($false)
$utf8Bom = [System.Text.UTF8Encoding]::new($true)
$latin1 = [System.Text.Encoding]::Latin1

$indented = "function Get-Greeting {`n    Write-Output 'é'`n}`n"
$unindented = $indented.Replace('    ', '')
$plural = "function Get-Items {`n  if (`$true) { Write-Output 1,2 }`n}`n"
$bracesOff = "function Get-Greeting`n{`n    Write-Output 'é'`n}`n"

$exported = "$indented`nExport-ModuleMember -Function Get-Greeting`n"

$cases = @(
    @{ Name = 'indentation.ps1'; Encoding = $utf8; Before = $unindented; After = $indented }
    @{ Name = 'braces.ps1'; Encoding = $utf8; Before = $bracesOff; After = $indented }
    @{
        Name     = 'plural-function-name.ps1'
        Encoding = $utf8
        Before   = $plural
        After    = $plural.Replace('  if', '    if').Replace('1,2', '1, 2')
    }
    @{ Name = 'exported-without-help.psm1'; Encoding = $utf8; Before = $exported; After = $exported }
    @{ Name = 'clean-bom.ps1'; Encoding = $utf8Bom; Before = $indented; After = $indented }
    @{ Name = 'bom.ps1'; Encoding = $utf8Bom; Before = $unindented; After = $indented }
    @{
        Name     = 'clean-crlf.ps1'
        Encoding = $utf8
        Before   = $indented.Replace("`n", "`r`n")
        After    = $indented.Replace("`n", "`r`n")
    }
    @{
        Name     = 'crlf.ps1'
        Encoding = $utf8
        Before   = $bracesOff.Replace("`n", "`r`n")
        After    = $indented.Replace("`n", "`r`n")
    }
    @{
        Name     = 'broken.ps1'
        Encoding = $utf8
        Before   = $unindented.TrimEnd("}`n")
        After    = $unindented.TrimEnd("}`n")
    }
    @{ Name = 'not-utf8.ps1'; Encoding = $latin1; Before = $unindented; After = $unindented }
)

function Get-EncodedByte {
    [CmdletBinding()]
    [OutputType([byte[]])]
    param(
        [Parameter(Mandatory)]
        [System.Text.Encoding]$Encoding,

        [Parameter(Mandatory)]
        [string]$Text
    )

    return [byte[]]($Encoding.GetPreamble() + $Encoding.GetBytes($Text))
}

function Invoke-Runner {
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory)]
        [string[]]$ArgumentList
    )

    Push-Location -LiteralPath $scratch
    try {
        $text = & pwsh -NoProfile -File $runner -RequireAnalyzer @ArgumentList 2>&1 | Out-String
        return [pscustomobject]@{ Output = $text; ExitCode = $LASTEXITCODE }
    } finally {
        Pop-Location
    }
}

$failures = 0
try {
    New-Item -ItemType Directory -Path $scratch | Out-Null
    $downloads = $env:RUNNER_TEMP ? $env:RUNNER_TEMP : $scratch
    $standards = & env "RUNNER_TEMP=$downloads" bash (Join-Path $root '.github/actions/download-standards/checkout.sh')
    if ($LASTEXITCODE -ne 0) {
        throw 'The settings could not be downloaded from melodic-software/standards.'
    }
    Copy-Item -LiteralPath (Join-Path $standards 'PSScriptAnalyzerSettings.psd1') -Destination $scratch
    foreach ($case in $cases) {
        $before = Get-EncodedByte -Encoding $case.Encoding -Text $case.Before
        [System.IO.File]::WriteAllBytes((Join-Path $scratch $case.Name), $before)
    }

    $fix = Invoke-Runner -ArgumentList (@('-Fix') + $cases.Name)

    foreach ($case in $cases) {
        $expected = Get-EncodedByte -Encoding $case.Encoding -Text $case.After
        $actual = [System.IO.File]::ReadAllBytes((Join-Path $scratch $case.Name))
        if ([Convert]::ToHexString($actual) -ne [Convert]::ToHexString($expected)) {
            $failures++
            Write-Output "FAIL: $($case.Name) after -Fix is:`n$($case.Encoding.GetString($actual))"
        }
    }
    foreach ($expected in @(
            '(?m)^Formatted indentation\.ps1\r?$'
            '(?m)^plural-function-name\.ps1:1:10 .*\[PSUseSingularNouns\]\r?$'
            '(?m)^exported-without-help\.psm1:1:10 .*\[PSProvideCommentHelp\]\r?$'
            '(?m)^broken\.ps1:1:23 .*\[MissingEndCurlyBrace\]\r?$'
            '(?m)^PSScriptAnalyzer could not format not-utf8\.ps1: '
        )) {
        if ($fix.Output -notmatch $expected) {
            $failures++
            Write-Output "FAIL: the output does not match $expected"
        }
    }
    if ($fix.Output -match 'Formatted clean') {
        $failures++
        Write-Output 'FAIL: a clean file was rewritten'
    }
    if ($fix.ExitCode -ne 2) {
        $failures++
        Write-Output "FAIL: exit $($fix.ExitCode), want 2 for the file that could not be formatted"
    }

    Set-Content -LiteralPath (Join-Path $scratch 'misspelled.psd1') -Value "@{ Sverity = @('Error') }"
    $brokenBySettings = 'clean-bom.ps1', 'exported-without-help.psm1'
    $rejection = Invoke-Runner -ArgumentList (@('-Settings', 'misspelled.psd1') + $brokenBySettings)
    foreach ($name in $brokenBySettings) {
        $expected = "(?m)^PSScriptAnalyzer error for $([regex]::Escape($name)): sverity is not"
        $lines = [regex]::Matches($rejection.Output, $expected)
        if ($lines.Count -ne 1) {
            $failures++
            Write-Output "FAIL: $($lines.Count) lines name the rejected settings key for $name, want 1"
        }
    }
    if ($rejection.ExitCode -ne 2) {
        $failures++
        Write-Output "FAIL: exit $($rejection.ExitCode), want 2 for settings that the analyzer rejects"
    }
    if ($failures) {
        Write-Output $fix.Output $rejection.Output
    }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures) {
    exit 1
}
Write-Output 'Invoke-PssaFix: all assertions passed.'
