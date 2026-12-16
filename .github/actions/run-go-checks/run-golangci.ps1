$ErrorActionPreference = 'Stop'

& $env:GOLANGCI_LINT config verify --config $env:CONFIG
if ($LASTEXITCODE -ne 0) {
    throw 'golangci-lint config verification failed.'
}

& $env:GOLANGCI_LINT run --config $env:CONFIG --timeout=10m `
    --issues-exit-code=42 --max-issues-per-linter=0 `
    --max-same-issues=0 ./...
$status = $LASTEXITCODE
if ($status -eq 42) {
    throw 'golangci-lint reported product findings.'
}
if ($status -ne 0) {
    throw "golangci-lint execution failed with status $status; rerun after resolving infrastructure/configuration."
}
