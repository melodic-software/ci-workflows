#Requires -Version 7.6
<#
.SYNOPSIS
    Run PSScriptAnalyzer over PowerShell files with fail-closed error handling.

.DESCRIPTION
    Runs each rule of a PSScriptAnalyzerSettings.psd1 ruleset exactly once on
    each .ps1/.psm1/.psd1 file. Findings and analyzer/engine errors are separate
    failure classes; neither is retried or suppressed.

    With no -Path, discovery is git-tracked: only *.ps1/*.psm1/*.psd1 files
    tracked by git are analyzed, so ignored or generated scripts in a dirty
    tree are never gated. When -Path is given, each directory is walked with
    Get-ChildItem -Force (a raw filesystem walk that does not consult
    .gitignore) so dot-prefixed directories (for example .github) are not
    silently skipped by Linux pwsh.

.PARAMETER Path
    Files and/or directories to analyze. List several after the script without
    naming -Path, because pwsh -File binds only one value to a named parameter.
    Directories are searched recursively. Empty (the default) runs git-tracked
    discovery over the whole repo; pass explicit paths to opt into a raw
    filesystem walk of exactly those paths.

.PARAMETER Settings
    Path to the PSScriptAnalyzerSettings.psd1 ruleset. CI passes it explicitly.
    When omitted, PSScriptAnalyzerSettings.psd1 in the current directory.

.PARAMETER CustomRuleFolder
    Folder with rule modules (*.psm1) that run beside the built-in rules.
    -Exclusion turns such a rule off; the settings do not. A finding of such a
    rule fails the run only when its file has more of them than on
    -CustomRuleBase. The others are listed.

.PARAMETER CustomRuleBase
    Commit or branch to compare the findings of the custom rules with. These
    rules then run only on files that differ from it. When omitted, they run on
    every file, and their findings are listed and fail nothing.

.PARAMETER ExcludePath
    Path substrings to skip (matched against forward-slash-normalized full
    paths). The .git directory is always skipped.

.PARAMETER Exclusion
    JSON list of objects with a glob, a reason and an optional rule. Without a
    rule the files are not analyzed; with one, only that rule is left out in
    them; a parse error is not a rule. Globs start at the current directory, and
    **/ matches any depth.

.PARAMETER FailOnNoFiles
    When set, exit 1 if no .ps1/.psm1/.psd1 files are found, instead of exit 0.
    Discovery does not count the -Settings file. A tripwire for
    sparse-checkout/path mistakes that would otherwise pass the gate on zero
    files. Only takes effect when the analyzer is installed.

.PARAMETER AnalyzerVersion
    Required exact PSScriptAnalyzer version. Defaults to the analyzer-version
    input default of the action.yml beside this script.

.PARAMETER RequireAnalyzer
    When set, exit 2 if PSScriptAnalyzer is not installed, instead of a warning
    and exit 0.

.PARAMETER Fix
    Before the analysis, apply the indentation, whitespace and brace rules of
    the settings to the files. No other rule is applied, because corrections
    such as PSUseSingularNouns rename functions.

.OUTPUTS
    Exit 0: no findings, no files to analyze when -FailOnNoFiles is not set, or
            PSScriptAnalyzer not installed when -RequireAnalyzer is not set.
    Exit 1: findings present (printed to the host), or no files found when
            -FailOnNoFiles is set.
    Exit 2: configuration or analyzer/engine failure. The other files are still
            analyzed and their findings printed.

.NOTES
    Upstream issue #1708 makes PSUseCorrectCasing intermittently crash the
    analyzer. Policy owners should leave that rule disabled until an official
    release fixes it. This runner treats every rule/engine error as a failed
    analysis instead of maintaining a second retry implementation.

    Upstream issue #1867 makes PSReservedCmdletChar and PSProvideCommentHelp
    crash at random in a file that calls Export-ModuleMember: both look up its
    parameters, which is not safe while other rules run. In such a file each of
    the two runs in a call of its own, after the other rules.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0, ValueFromRemainingArguments)]
    [string[]]$Path = @(),
    [string]$Settings,
    [string]$CustomRuleFolder,
    [string]$CustomRuleBase,
    [string[]]$ExcludePath = @(),
    [string]$Exclusion,
    [switch]$FailOnNoFiles,
    [string]$AnalyzerVersion,
    [switch]$RequireAnalyzer,
    [switch]$Fix
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

function Test-PathExcluded {
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)]
        [string]$FullPath,

        [Parameter(Mandatory)]
        [AllowEmptyCollection()]
        [string[]]$Patterns
    )

    $normalized = $FullPath -replace '\\', '/'
    if ($normalized -match '/\.git/') {
        return $true
    }
    foreach ($pattern in $Patterns) {
        $needle = ($pattern -replace '\\', '/').Trim('/')
        if ($needle -and $normalized -like "*$needle*") {
            return $true
        }
    }
    return $false
}

function ConvertTo-PathPattern {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)]
        [string]$Glob
    )

    $escaped = [regex]::Escape(($Glob -replace '\\', '/' -replace '^\./'))
    $pattern = $escaped.Replace('\*\*/', '(?:.*/)?').Replace('\*\*', '.*').Replace('\*', '[^/]*').Replace('\?', '[^/]')
    return "^$pattern`$"
}

function ConvertFrom-ExclusionList {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyString()]
        [string]$Json
    )

    foreach ($entry in ($Json.Trim() ? ($Json | ConvertFrom-Json -AsHashtable -NoEnumerate) : @())) {
        $isUsable = $entry -is [hashtable] -and $entry.ContainsKey('glob') -and $entry.ContainsKey('reason') -and
        -not ($entry.GetEnumerator() | Where-Object {
                $_.Key -cnotin 'glob', 'rule', 'reason' -or $_.Value -isnot [string] -or -not $_.Value.Trim()
            })
        if (-not $isUsable) {
            throw 'an entry takes only a glob, a reason and an optional rule, each a text that is not blank'
        }
        @{
            Glob    = $entry.glob
            Rule    = $entry['rule']
            Reason  = $entry.reason
            Pattern = ConvertTo-PathPattern -Glob $entry.glob
            Files   = [System.Collections.Generic.HashSet[string]]::new()
        }
    }
}

function Test-LeftOut {
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)]
        [AllowEmptyCollection()]
        [hashtable[]]$Exclusions,

        [Parameter(Mandatory)]
        [string]$Location,

        [string]$Rule
    )

    $relative = $Location -replace '\\', '/'
    $matching = @($Exclusions | Where-Object {
            (-not $_.Rule -or $_.Rule -ceq $Rule) -and $relative -cmatch $_.Pattern
        })
    $matching | ForEach-Object { [void]$_.Files.Add($relative) }
    return $matching.Count -gt 0
}

filter Format-Exclusion {
    $subject = $_.Rule ? "$($_.Rule | ConvertTo-Json) in " : ''
    "PSScriptAnalyzer: left out $subject$($_.Files.Count) file(s) that match " +
    "$($_.Glob | ConvertTo-Json), because $($_.Reason | ConvertTo-Json)"
}

function Get-FormattingSetting {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)]
        [hashtable]$Ruleset
    )

    $configured = $Ruleset['Rules'] ?? @{}
    $formatting = @{ IncludeRules = @(); Rules = @{} }
    foreach ($rule in 'PSUseConsistentIndentation', 'PSUseConsistentWhitespace',
        'PSPlaceOpenBrace', 'PSPlaceCloseBrace') {
        if ($configured.ContainsKey($rule) -and $rule -notin $Ruleset['ExcludeRules']) {
            $formatting.IncludeRules += $rule
            $formatting.Rules[$rule] = $configured[$rule]
        }
    }
    return $formatting
}

function Get-AnalysisPass {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)]
        [string]$File,

        [Parameter(Mandatory)]
        [string]$Settings,

        [Parameter(Mandatory)]
        [hashtable]$Ruleset
    )

    if (-not (Select-String -LiteralPath $File -Pattern 'Export-ModuleMember' -SimpleMatch -Quiet)) {
        return @{ Settings = $Settings }
    }
    $exportReaders = 'PSReservedCmdletChar', 'PSProvideCommentHelp'
    @{ Settings = $Settings; ExcludeRule = $exportReaders }
    foreach ($rule in $exportReaders) {
        if (-not $Ruleset['IncludeRules'] -or ($Ruleset.IncludeRules | Where-Object { $rule -like $_ })) {
            $alone = $Ruleset.Clone()
            $alone.IncludeRules = @($rule)
            @{ Settings = $alone }
        }
    }
}

function Get-BasePath {
    [CmdletBinding()]
    [OutputType([System.Collections.Generic.Dictionary[string, string]])]
    param(
        [Parameter(Mandatory)]
        [string]$Commit
    )

    $renames = & git diff --relative --diff-filter=R --find-renames --name-status -z $Commit
    if ($LASTEXITCODE -ne 0) {
        throw "git diff against $Commit failed"
    }
    $fields = ($renames -join "`n") -split "`0"
    $basePaths = [System.Collections.Generic.Dictionary[string, string]]::new()
    for ($index = 0; $index + 2 -lt $fields.Count; $index += 3) {
        $basePaths[$fields[$index + 2]] = $fields[$index + 1]
    }
    return $basePaths
}

function Get-UnchangedFile {
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)]
        [string]$Commit
    )

    $onBase = & git ls-tree -r --name-only -z $Commit
    if ($LASTEXITCODE -ne 0) {
        throw "git ls-tree of $Commit failed"
    }
    $changed = & git diff --relative --name-only -z $Commit
    if ($LASTEXITCODE -ne 0) {
        throw "git diff against $Commit failed"
    }
    $changedNames = [System.Collections.Generic.HashSet[string]]::new([string[]](($changed -join "`n") -split "`0"))
    ($onBase -join "`n") -split "`0" | Where-Object { -not $changedNames.Contains($_) }
}

function Get-BaseRuleCount {
    [CmdletBinding()]
    [OutputType([hashtable])]
    param(
        [Parameter(Mandatory)]
        [string]$Commit,

        [Parameter(Mandatory)]
        [string]$File,

        [Parameter(Mandatory)]
        [string[]]$RulePath
    )

    $counts = @{}
    if (-not (& git ls-tree --name-only $Commit -- $File)) {
        return $counts
    }
    $copy = Join-Path ([System.IO.Path]::GetTempPath()) "$(New-Guid)$([System.IO.Path]::GetExtension($File))"
    try {
        & git cat-file blob "${Commit}:./$File" > $copy
        if ($LASTEXITCODE -ne 0) {
            throw "git cat-file of $File at $Commit failed"
        }
        Invoke-ScriptAnalyzer -Path $copy -Settings @{} -CustomRulePath $RulePath -ErrorAction Stop |
            Group-Object RuleName | ForEach-Object { $counts[$_.Name] = $_.Count }
    } finally {
        Remove-Item -LiteralPath $copy -ErrorAction Ignore
    }
    return $counts
}

function Get-ParseError {
    [CmdletBinding()]
    [OutputType([System.Management.Automation.Language.ParseError])]
    param(
        [Parameter(Mandatory)]
        [string]$File
    )

    $parseErrors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($File, [ref]$null, [ref]$parseErrors)
    $dependsOnInstalledModules = 'TypeNotFound', 'ModuleNotFoundDuringParse'
    $parseErrors | Where-Object ErrorId -NotIn $dependsOnInstalledModules
}

function Update-FileFormat {
    [CmdletBinding(SupportsShouldProcess)]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)]
        [string]$File,

        [Parameter(Mandatory)]
        [hashtable]$Formatting
    )

    $utf8 = [System.Text.UTF8Encoding]::new($false, $true)
    $reader = [System.IO.StreamReader]::new($File, $utf8, $true)
    try {
        $text = $reader.ReadToEnd()
        $encoding = $reader.CurrentEncoding
    } finally {
        $reader.Dispose()
    }
    if (-not $text.Trim()) {
        return $false
    }
    $formatted = Invoke-Formatter -ScriptDefinition $text -Settings $Formatting -ErrorAction Stop
    if ($formatted -ceq $text -or -not $PSCmdlet.ShouldProcess($File)) {
        return $false
    }
    [System.IO.File]::WriteAllText($File, $formatted, $encoding)
    return $true
}

if (-not $AnalyzerVersion) {
    $metadata = Join-Path $PSScriptRoot 'action.yml'
    $pattern = '(?m)^  analyzer-version:\r?\n(?:    .*\r?\n)*?    default: ([0-9]+(?:\.[0-9]+)+)\r?$'
    if (-not (Test-Path -LiteralPath $metadata -PathType Leaf) -or
        (Get-Content -LiteralPath $metadata -Raw) -notmatch $pattern) {
        Write-Error ("$metadata has no version at inputs.analyzer-version.default. Restore that default, or pass " +
            '-AnalyzerVersion.') -ErrorAction Continue
        exit 2
    }
    $AnalyzerVersion = $Matches[1]
}
$installCommand = "Install-PSResource PSScriptAnalyzer -Version $AnalyzerVersion -TrustRepository"

$module = Get-Module -ListAvailable -Name PSScriptAnalyzer |
    Where-Object { $_.Version -eq [version]$AnalyzerVersion } |
    Select-Object -First 1
if (-not $module) {
    if ($RequireAnalyzer) {
        Write-Error ("PSScriptAnalyzer $AnalyzerVersion is not installed, so nothing was analyzed. Install it with " +
            "'$installCommand'. Dropping -RequireAnalyzer is not a fix.") -ErrorAction Continue
        exit 2
    }
    Write-Warning "PSScriptAnalyzer $AnalyzerVersion not installed — skipping (CI is the authoritative gate)."
    exit 0
}

if (-not $Settings) {
    $Settings = Join-Path $PWD.Path 'PSScriptAnalyzerSettings.psd1'
}
if (-not (Test-Path -LiteralPath $Settings -PathType Leaf)) {
    Write-Error ("Settings file not found: $Settings. Run from the repository root, or pass the ruleset with " +
        '-Settings.') -ErrorAction Continue
    exit 2
}
try {
    $ruleset = Import-PowerShellDataFile -LiteralPath $Settings
} catch {
    Write-Error "Settings file $Settings cannot be read: $($_.Exception.Message) Correct the file." `
        -ErrorAction Continue
    exit 2
}

try {
    $exclusions = @(ConvertFrom-ExclusionList -Json $Exclusion)
} catch {
    Write-Error ("The exclusions cannot be used: $($_.Exception.Message). Pass a JSON list of objects with a glob " +
        'and a reason, and a rule to leave out one rule only. A placeholder reason is not a fix.') -ErrorAction Continue
    exit 2
}

$customRules = @()
if ($CustomRuleFolder) {
    $customRules = @(Get-ChildItem -LiteralPath $CustomRuleFolder -Filter *.psm1 -File -ErrorAction Ignore)
    if (-not $customRules) {
        Write-Error ("$CustomRuleFolder has no rule module (*.psm1). Restore the folder, or pass the one that has " +
            'the modules with -CustomRuleFolder.') -ErrorAction Continue
        exit 2
    }
}
$basePaths = @{}
$unchangedFiles = [System.Collections.Generic.HashSet[string]]::new()
if ($customRules -and $CustomRuleBase) {
    $baseCommit = & git merge-base $CustomRuleBase HEAD
    if ($LASTEXITCODE -ne 0) {
        Write-Error ("This clone has no common commit of $CustomRuleBase and HEAD, so old findings of the custom " +
            'rules cannot be told from new ones. Fetch the history of both. Dropping -CustomRuleBase is not a fix.') `
            -ErrorAction Continue
        exit 2
    }
    $basePaths = Get-BasePath -Commit $baseCommit
    Get-UnchangedFile -Commit $baseCommit | ForEach-Object { [void]$unchangedFiles.Add($_) }
}

$candidates = [System.Collections.Generic.List[string]]::new()
if ($Path.Count -eq 0) {
    $raw = & git -c core.quotePath=false ls-files -z -- ':(icase)*.ps1' ':(icase)*.ps[md]1'
    if ($LASTEXITCODE -ne 0) {
        Write-Error ('git ls-files failed. Run this inside a Git checkout, or name the files after the script, ' +
            'without -Path.') -ErrorAction Continue
        exit 2
    }
    foreach ($rel in ($raw -join "`n") -split "`0" | Where-Object { $_ }) {
        if (Test-Path -LiteralPath $rel -PathType Leaf) {
            $candidates.Add((Resolve-Path -LiteralPath $rel).Path)
        }
    }
} else {
    foreach ($entry in $Path) {
        if (Test-Path -LiteralPath $entry -PathType Leaf) {
            $candidates.Add((Resolve-Path -LiteralPath $entry).Path)
        } elseif (Test-Path -LiteralPath $entry -PathType Container) {
            Get-ChildItem -LiteralPath $entry -Recurse -Force -File |
                ForEach-Object { $candidates.Add($_.FullName) }
        } else {
            Write-Error ("Path not found: $entry. Correct it. Name several files after the script as separate " +
                'arguments, without -Path.') -ErrorAction Continue
            exit 2
        }
    }
}
$files = @($candidates | Where-Object {
        [System.IO.Path]::GetExtension($_) -in '.ps1', '.psm1', '.psd1' -and
        -not (Test-PathExcluded -FullPath $_ -Patterns $ExcludePath) -and
        -not (Test-LeftOut -Exclusions $exclusions -Location ([System.IO.Path]::GetRelativePath($PWD.Path, $_)))
    })

$discoveredSettings = $Path.Count -eq 0 ? (Resolve-Path -LiteralPath $Settings).Path : $null
if (-not ($files -ne $discoveredSettings)) {
    $exclusions | Format-Exclusion
    if ($FailOnNoFiles) {
        Write-Error ('No .ps1/.psm1/.psd1 files matched besides the settings, but -FailOnNoFiles is set. Correct the ' +
            'paths, -ExcludePath or -Exclusion. Dropping -FailOnNoFiles is not a fix while the repository has ' +
            'PowerShell files.') -ErrorAction Continue
        exit 1
    }
    Write-Output 'No .ps1/.psm1/.psd1 files to analyze besides the settings.'
    exit 0
}

try {
    Import-Module PSScriptAnalyzer -RequiredVersion $AnalyzerVersion -ErrorAction Stop
} catch {
    Write-Error ("Import-Module failed: $($_.Exception.Message) Reinstall the analyzer with " +
        "'$installCommand -Reinstall'.") -ErrorAction Continue
    exit 2
}

$findingCount = 0
$customRuleFileCount = 0
$oldFindings = [System.Collections.Generic.List[string]]::new()
$failedFiles = [System.Collections.Generic.HashSet[string]]::new()

$formatting = Get-FormattingSetting -Ruleset $ruleset

foreach ($file in $files) {
    $location = [System.IO.Path]::GetRelativePath($PWD.Path, $file)
    $parseErrors = @(Get-ParseError -File $file)
    if ($parseErrors) {
        $parseErrors | ForEach-Object {
            Write-Output ('{0}:{1}:{2} {3} [{4}]' -f $location, $_.Extent.StartLineNumber,
                $_.Extent.StartColumnNumber, $_.Message, $_.ErrorId)
        }
        $findingCount += $parseErrors.Count
        continue
    }
    if ($Fix -and $formatting.IncludeRules) {
        try {
            if (Update-FileFormat -File $file -Formatting $formatting) {
                Write-Output "Formatted $location"
            }
        } catch {
            Write-Output "PSScriptAnalyzer could not format ${location}: $($_.Exception.Message)"
            [void]$failedFiles.Add($file)
        }
    }
    $findings = @()
    $analysisErrors = @()
    foreach ($pass in Get-AnalysisPass -File $file -Settings $Settings -Ruleset $ruleset) {
        $passErrors = @()
        $params = $pass + @{
            Path          = [WildcardPattern]::Escape($file)
            ErrorVariable = 'passErrors'
            ErrorAction   = 'SilentlyContinue'
        }
        try {
            $findings += @(Invoke-ScriptAnalyzer @params)
        } catch {
            $passErrors = @($_)
        }
        $analysisErrors += $passErrors
    }
    $risenRules = @()
    $relative = $location -replace '\\', '/'
    $isLink = $null -ne (Get-Item -LiteralPath $file -Force).LinkTarget
    if ($customRules -and -not $isLink -and -not $unchangedFiles.Contains($relative)) {
        $customRuleFileCount++
        try {
            $customFindings = @(Invoke-ScriptAnalyzer -Path ([WildcardPattern]::Escape($file)) `
                    -Settings @{} -CustomRulePath $customRules.FullName -ErrorAction Stop | Where-Object {
                    -not (Test-LeftOut -Exclusions $exclusions -Location $location -Rule $_.RuleName)
                })
            $baseCounts = @{}
            if ($customFindings -and $CustomRuleBase) {
                $baseCounts = Get-BaseRuleCount -Commit $baseCommit -File ($basePaths[$relative] ?? $relative) `
                    -RulePath $customRules.FullName
            }
            foreach ($group in $customFindings | Group-Object RuleName) {
                $before = $baseCounts[$group.Name] ?? 0
                if ($CustomRuleBase -and $group.Count -gt $before) {
                    $findings += $group.Group
                    $risenRules += "$location [$($group.Name)]: $before before this change, $($group.Count) now. " +
                    "Correct findings of that rule in that file until it has $before."
                } else {
                    $group.Group | ForEach-Object {
                        $oldFindings.Add("${location}:$($_.Line):$($_.Column) $($_.Message) [$($_.RuleName)]")
                    }
                }
            }
        } catch {
            $analysisErrors += $_
        }
    }
    $analysisErrors | Where-Object { $_ } | ForEach-Object {
        [void]$failedFiles.Add($file)
        "PSScriptAnalyzer error for ${location}: $($_.Exception.Message)"
    } | Select-Object -Unique
    $findingLines = @($findings | Where-Object {
            -not (Test-LeftOut -Exclusions $exclusions -Location $location -Rule $_.RuleName)
        } | ForEach-Object {
            '{0}:{1}:{2} {3} [{4}]' -f $location, $_.Line, $_.Column, $_.Message, $_.RuleName
        } | Select-Object -Unique)
    $findingLines
    $risenRules
    $findingCount += $findingLines.Count
}

$exclusions | Format-Exclusion
if ($customRules -and $CustomRuleBase) {
    Write-Output ("PSScriptAnalyzer: the custom rules checked only the $customRuleFileCount file(s) that differ from " +
        "$CustomRuleBase.")
}
if ($findingCount -gt 0) {
    Write-Output ''
    Write-Output "PSScriptAnalyzer: $findingCount finding(s) across $($files.Count) file(s)."
    Write-Output ('Fix the code at each location above. Excluding the file, suppressing the rule or ' +
        'changing the settings is not a fix.')
}
if ($oldFindings) {
    Write-Output ("PSScriptAnalyzer: $($oldFindings.Count) finding(s) of the custom rules do not fail this run, " +
        'because it did not add them or has no base branch to compare with:')
    $oldFindings
}
if ($failedFiles.Count -gt 0) {
    Write-Output ''
    Write-Output ("PSScriptAnalyzer failed on $($failedFiles.Count) of $($files.Count) file(s), named above, so " +
        'the check is incomplete. Correct what the error names. A NullReferenceException can be an intermittent ' +
        'analyzer bug (https://github.com/PowerShell/PSScriptAnalyzer/issues/1867): run the check again. ' +
        'Excluding the file or turning a rule off is not a fix.')
    exit 2
}
if ($findingCount -gt 0) {
    exit 1
}

$verdict = $oldFindings ? 'no new finding' : 'clean'
Write-Output "PSScriptAnalyzer: $verdict across $($files.Count) file(s)."
exit 0
