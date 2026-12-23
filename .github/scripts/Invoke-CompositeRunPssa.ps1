#Requires -Version 7.4
<#
.SYNOPSIS
    Run PSScriptAnalyzer over the PowerShell embedded in composite action `run:` blocks.

.DESCRIPTION
    No existing check sees that PowerShell. actionlint reads workflows only, the
    `powershell` check discovers *.ps1/*.psm1, and composite-run-shellcheck.sh —
    this check's bash/sh sibling — announces every pwsh block as skipped rather
    than analyzing it.

    This extracts each pwsh/powershell `run:` block and hands it to the repo's
    single PSScriptAnalyzer runner under the same contract that sibling applies
    to bash/sh: expression substitution, line-number mapping, and guards that
    stop a selector matching nothing from passing as a clean scan.

    Analysis itself is delegated to .github/actions/psscriptanalyzer/Invoke-Pssa.ps1
    so the repo keeps one analyzer invocation and one pinned version, read here
    from the `powershell` action's own `analyzer-version` default.

.PARAMETER Path
    Composite action metadata files to check, each a repo-relative path. Empty
    (the default) checks every tracked .github/actions/*/action.yml.

.PARAMETER AnalyzerVersion
    Required exact PSScriptAnalyzer version. Defaults to the `powershell`
    action's `analyzer-version` input default, so the pin has one home.

.OUTPUTS
    Exit 0: every extracted block is clean.
    Exit 1: findings present, or a guard proved the scan was not what it claimed.
    Exit 2: configuration, extraction, or analyzer/engine failure.

.NOTES
    Run from the repository root. Requires yq (mikefarah, preinstalled on
    ubuntu-24.04) — the same exception composite-run-shellcheck.sh takes — and
    PSScriptAnalyzer on the module path, which the `powershell` action installs
    for the CI job this runs in.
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

$settings = 'PSScriptAnalyzerSettings.psd1'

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

    $builder = [System.Text.StringBuilder]::new()
    $cursor = 0
    while ($true) {
        $start = $Script.IndexOf('${{', $cursor, [StringComparison]::Ordinal)
        if ($start -lt 0) {
            break
        }
        $close = $Script.IndexOf('}}', $start, [StringComparison]::Ordinal)
        if ($close -lt 0) {
            break
        }
        $expression = $Script.Substring($start, $close + 2 - $start)
        [void]$builder.Append($Script.Substring($cursor, $start - $cursor))
        [void]$builder.Append([regex]::Replace($expression, '[^\r\n]', '_'))
        $cursor = $close + 2
    }
    [void]$builder.Append($Script.Substring($cursor))
    return $builder.ToString()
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
        "$runner would self-skip and pass this check on zero analysis.")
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
$null = New-Item -ItemType Directory -Path $workdir -Force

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

        $expectedQuery = '[.runs.steps[] | select(has("run"))' +
        ' | select((.shell // "") | test("^(pwsh|powershell)( |$)"))] | length'
        $expected = [int]@(Invoke-Yq -Expression $expectedQuery -File $file)[0]
        $produced = 0

        $entryQuery = '.runs.steps | to_entries[] | select(.value | has("run"))' +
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

            $body = (Invoke-Yq -Expression ".runs.steps[$index].run" -File $file) -join "`n"

            $bodyLine = if ($style -in 'literal', 'folded') { [int]$scalarLine + 1 } else { [int]$scalarLine }
            $content = ("`n" * ($bodyLine - 1)) + (ConvertTo-SanitizedScript -Script $body)

            $actionDirectory = Split-Path -Path (Split-Path -Path $file -Parent) -Leaf
            $leaf = '{0}.{1}.step-{2}.ps1' -f $ordinal, $actionDirectory, $index
            Set-Content -LiteralPath (Join-Path $workdir $leaf) -Value $content -NoNewline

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

    & $runner -Path $workdir -Settings $settings -FailOnNoFiles -AnalyzerVersion $AnalyzerVersion
    exit $LASTEXITCODE
} finally {
    Remove-Item -LiteralPath $workdir -Recurse -Force -ErrorAction SilentlyContinue
}
