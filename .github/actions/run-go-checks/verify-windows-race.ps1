$ErrorActionPreference = 'Stop'

$compiler = (Get-Command gcc.exe -ErrorAction Stop).Source
$runtimeLibrary = (& $compiler --print-file-name libsynchronization.a).Trim()
if ($LASTEXITCODE -ne 0 -or
    $runtimeLibrary -eq 'libsynchronization.a' -or
    -not (Test-Path -LiteralPath $runtimeLibrary -PathType Leaf)) {
    throw 'The Windows race detector requires GCC with mingw-w64 runtime libraries version 8 or later.'
}
