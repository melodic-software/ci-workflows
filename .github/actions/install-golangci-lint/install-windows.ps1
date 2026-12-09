$ErrorActionPreference = 'Stop'

$version = $env:GOLANGCI_LINT_VERSION
$archiveName = "golangci-lint-$version-windows-amd64.zip"
$memberRoot = "golangci-lint-$version-windows-amd64"
$url = "https://github.com/golangci/golangci-lint/releases/download/v$version/$archiveName"
$runtimeRoot = Join-Path $env:RUNNER_TEMP 'ci-workflows\golangci-lint'
$destination = Join-Path $runtimeRoot 'golangci-lint.exe'
$work = Join-Path $env:RUNNER_TEMP ([IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $runtimeRoot, $work -Force | Out-Null
try {
    $archive = Join-Path $work $archiveName
    & curl.exe -q --fail --silent --show-error --location `
        --proto '=https' --proto-redir '=https' `
        --connect-timeout 10 --max-time 120 `
        --retry 8 --retry-all-errors --retry-max-time 300 `
        --output $archive -- $url
    if ($LASTEXITCODE -ne 0) { throw "curl failed with status $LASTEXITCODE" }
    $actualHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $env:GOLANGCI_LINT_SHA256) {
        throw "golangci-lint checksum mismatch: $actualHash"
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $work
    $source = Join-Path $work "$memberRoot\golangci-lint.exe"
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw 'Verified archive is missing golangci-lint.exe.'
    }
    Copy-Item -LiteralPath $source -Destination $destination -Force
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
$actual = (& $destination version --short).Trim()
if ($LASTEXITCODE -ne 0 -or $actual -ne $version) {
    throw "Expected golangci-lint $version, got $actual."
}
Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "binary=$destination"
