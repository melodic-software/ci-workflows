#Requires -Version 7.6

<#
.SYNOPSIS
    Run PSScriptAnalyzer over the PowerShell embedded in composite action `run:` blocks.

.PARAMETER Path
    Composite action metadata files to check, each a repo-relative path. Empty
    (the default) checks every tracked .github/actions/*/action.yml.

.PARAMETER AnalyzerVersion
    Required exact PSScriptAnalyzer version. Defaults to the
    `psscriptanalyzer` action's `analyzer-version` input default.

.OUTPUTS
    Exit 0: every extracted block is clean.
    Exit 1: findings present, or a guard proved the scan was not what it claimed.
    Exit 2: configuration, extraction, or analyzer/engine failure.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0, ValueFromRemainingArguments)]
    [string[]]$Path = @(),

    [string]$AnalyzerVersion
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$actionMetadata = '.github/actions/psscriptanalyzer/action.yml'
$runner = '.github/actions/psscriptanalyzer/Invoke-Pssa.ps1'

$downloadStandards = '.github/actions/download-standards/checkout.sh'

$stepsQuery = '.runs.steps |= (if tag == "!!seq" then [.[] | (.parallel // [.])[]] else . end) | .runs.steps'

function Write-Annotation {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)]
        [string]$Message,

        [string]$File
    )

    $scope = if ($File) { "error file=$File" } else { 'error' }
    Write-Output "::${scope}::Invoke-CompositeRunPssa: $Message"
}

function Invoke-Yq {
    [CmdletBinding()]
    [OutputType([string[]])]
    param(
        [Parameter(Mandatory)]
        [string]$Expression,

        [Parameter(Mandatory)]
        [string]$File
    )

    try {
        $output = [string[]]@(& yq -r $Expression $File)
    } catch {
        Write-Annotation -File $File -Message "yq could not be run: $($_.Exception.Message)"
        exit 2
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Annotation -File $File -Message "yq could not read $File."
        exit 2
    }
    # PowerShell unrolls a returned collection, so callers that index a result re-wrap it with @():
    # https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_return
    return $output
}

function ConvertTo-SanitizedScript {
    # `${` opens a braced variable name, so a raw `${{ }}` is a parse error masking every finding:
    # https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_variables
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Script
    )

    $span = "\$\{\{(?:'[^']*'|(?!\$\{\{)[^'])*?\}\}"
    return [regex]::Replace($Script, $span, { param($match) $match.Value -replace '[^\r\n]', '_' })
}

if (-not $AnalyzerVersion) {
    if (-not (Test-Path -LiteralPath $actionMetadata -PathType Leaf)) {
        Write-Annotation -Message "$actionMetadata not found — run from the repository root."
        exit 2
    }
    $AnalyzerVersion = @(Invoke-Yq -Expression '.inputs."analyzer-version".default' -File $actionMetadata)[0]
    if (-not $AnalyzerVersion -or $AnalyzerVersion -eq 'null') {
        Write-Annotation -File $actionMetadata -Message 'analyzer-version has no default to pin against.'
        exit 2
    }
}

try {
    $required = [version]$AnalyzerVersion
} catch {
    Write-Annotation -Message "analyzer-version '$AnalyzerVersion' is not a version string."
    exit 2
}

$module = Get-Module -ListAvailable -Name PSScriptAnalyzer |
    Where-Object { $_.Version -eq $required } |
    Select-Object -First 1
if (-not $module) {
    Write-Annotation -Message ("PSScriptAnalyzer $AnalyzerVersion is not installed; " +
        "$runner would self-skip and pass this check on zero analysis. " +
        "Fix: run 'Install-PSResource -Name PSScriptAnalyzer -Version $AnalyzerVersion -TrustRepository' in pwsh. " +
        'Not a fix: passing the version that is installed as -AnalyzerVersion, or leaving this check out.')
    exit 2
}

$files = @($Path)
if ($files.Count -eq 0) {
    $raw = & git -c core.quotePath=false ls-files -z -- '.github/actions/*/action.yml'
    if ($LASTEXITCODE -ne 0) {
        Write-Annotation -Message 'git ls-files failed — not a git checkout?'
        exit 2
    }
    $files = @(($raw -join "`n") -split "`0" | Where-Object { $_ })
}
if ($files.Count -eq 0) {
    Write-Annotation -Message 'no composite action metadata files to check.'
    exit 1
}

foreach ($file in $files) {
    $reason = if (-not $file) {
        'empty'
    } elseif ([System.IO.Path]::IsPathRooted($file)) {
        'an absolute path'
    } elseif (($file -split '[\\/]') -contains '..') {
        'a path with a ".." component'
    } elseif ($file.StartsWith('-')) {
        'a path starting with "-"'
    } elseif (-not (Split-Path -Path $file -Parent)) {
        'not inside an action directory'
    }
    if ($reason) {
        Write-Annotation -Message ("'$file' is $reason; each argument must be a repo-relative path" +
            ' — run from the repository root.')
        exit 1
    }
}

$temp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$workdir = Join-Path $temp "composite-run-pssa-$([guid]::NewGuid())"
$blocks = Join-Path $workdir 'blocks'
$null = New-Item -ItemType Directory -Path $blocks -Force

try {
    $total = 0
    $ordinal = 0

    foreach ($file in $files) {
        $ordinal++
        Write-Output "visit $file"

        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
            Write-Annotation -Message "$file does not exist."
            exit 2
        }

        $using = @(Invoke-Yq -Expression '.runs.using // ""' -File $file)[0]
        if ($using -ne 'composite') {
            $shown = if ($using) { $using } else { '<unset>' }
            Write-Output "skip ${file}: runs.using is $shown, not composite"
            continue
        }

        $expectedQuery = $stepsQuery + ' | [.[] | select(has("run"))' +
        ' | select((.shell // "") | test("^(pwsh|powershell)( |$)"))] | length'
        $expected = [int]@(Invoke-Yq -Expression $expectedQuery -File $file)[0]
        $produced = 0

        $entryQuery = $stepsQuery + ' | to_entries[] | select(.value | has("run"))' +
        ' | (.key | tostring) + "\t" + (.value.shell // "") + "\t"' +
        ' + (.value.run | line | tostring) + "\t" + (.value.run | style)'
        foreach ($entry in (Invoke-Yq -Expression $entryQuery -File $file)) {
            if (-not $entry) {
                continue
            }
            $index, $shell, $scalarLine, $style = $entry -split "`t", 4

            if ($index -notmatch '^\d+$') {
                Write-Annotation -File $file -Message "runs.steps is not a sequence (key '$index')."
                exit 1
            }

            # GitHub runs a custom shell `command [options] {0}` by its first word, and `powershell` is Desktop:
            # https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#custom-shell
            if (-not $shell) {
                Write-Annotation -File $file -Message ("runs.steps[$index] has a run: block with no shell:;" +
                    ' refusing to guess the dialect.')
                exit 1
            }
            if ($shell -cnotmatch '^(pwsh|powershell)( |$)') {
                Write-Output "skip $file runs.steps[${index}]: shell is $shell, not pwsh/powershell"
                continue
            }
            $dialect = ($shell -split ' ', 2)[0]

            $body = (Invoke-Yq -Expression "$stepsQuery | .[$index].run" -File $file) -join "`n"

            $bodyLine = if ($style -in 'literal', 'folded') { [int]$scalarLine + 1 } else { [int]$scalarLine }
            $content = ("`n" * ($bodyLine - 1)) + (ConvertTo-SanitizedScript -Script $body)

            $actionDirectory = Split-Path -Path (Split-Path -Path $file -Parent) -Leaf
            $leaf = '{0}.{1}.step-{2}.ps1' -f $ordinal, $actionDirectory, $index
            Set-Content -LiteralPath (Join-Path $blocks $leaf) -Value $content -NoNewline

            $produced++
            $total++
            Write-Output "check $file runs.steps[$index] (shell: $dialect) as $leaf"
        }

        if ($produced -ne $expected) {
            Write-Annotation -File $file -Message "extracted $produced of $expected pwsh/powershell run: block(s)."
            exit 1
        }
    }

    if ($total -eq 0) {
        Write-Annotation -Message ('no pwsh/powershell run: block was extracted;' +
            ' the file set or the extraction is wrong.')
        exit 1
    }

    Write-Output ''
    Write-Output ("Analyzing $total embedded run: block(s); a reported line is the line" +
        ' in the action.yml it was extracted from.')

    $downloads = $env:RUNNER_TEMP ? $env:RUNNER_TEMP : $workdir
    $standards = & env "RUNNER_TEMP=$downloads" bash $downloadStandards
    if ($LASTEXITCODE -ne 0) {
        Write-Annotation -Message 'the settings could not be downloaded from melodic-software/standards.'
        exit 2
    }
    $settings = Join-Path $standards 'PSScriptAnalyzerSettings.psd1'
    & $runner -Path $blocks -Settings $settings -FailOnNoFiles -AnalyzerVersion $AnalyzerVersion
    exit $LASTEXITCODE
} finally {
    Remove-Item -LiteralPath $workdir -Recurse -Force -ErrorAction SilentlyContinue
}
