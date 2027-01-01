#!/usr/bin/env bash
set -euo pipefail

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if found="$(PROJECT=fixtures/dotnet/bad/bad.csproj bash "$action_directory/run.sh" whitespace 2>&1)"; then
  echo "::error::The .NET format check passed a file with a whitespace mistake, fixtures/dotnet/bad/Calculator.cs."
  exit 1
fi
if [[ "$found" != *"Calculator.cs(12,"*"error WHITESPACE"* ]]; then
  printf '%s\n' "$found"
  echo "::error::The .NET format check failed without naming the whitespace mistake in line 12 of fixtures/dotnet/bad/Calculator.cs."
  exit 1
fi
echo "The .NET format check refused the planted whitespace mistake."
