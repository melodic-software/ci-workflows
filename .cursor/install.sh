#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$repo_root"

log() { printf 'install: %s\n' "$*"; }

profile="$HOME/.bashrc"
env_line() {
  grep -qxF "$1" "$profile" 2>/dev/null || printf '%s\n' "$1" >>"$profile"
}

if [[ -f .node-version ]]; then
  node_pin="$(tr -d '[:space:]' <.node-version)"
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    log "nvm not found at $NVM_DIR; installing nvm"
    mkdir -p "$NVM_DIR"
    nvm_installer="$(mktemp)"
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-delay 3 \
      https://raw.githubusercontent.com/nvm-sh/nvm/977563e97ddc66facf3a8e31c6cff01d236f09bd/install.sh \
      -o "$nvm_installer" # v0.40.3
    echo "2d8359a64a3cb07c02389ad88ceecd43f2fa469c06104f92f98df5b6f315275f  $nvm_installer" |
      sha256sum -c --strict -
    PROFILE=/dev/null bash "$nvm_installer"
    rm -f "$nvm_installer"
  fi

  set +u # nvm.sh reads intentionally-unset variables under `set -u`
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  if [[ "$(nvm version "$node_pin" 2>/dev/null)" != "v$node_pin" ]]; then
    log "installing Node $node_pin"
    nvm install "$node_pin"
  else
    log "Node $node_pin already installed"
  fi
  nvm alias default "$node_pin" >/dev/null
  set -u

  node_bin="$NVM_DIR/versions/node/v$node_pin/bin"
  if [[ -d "$node_bin" ]]; then
    env_line "export NVM_DIR=\"$NVM_DIR\""
    env_line "export PATH=\"$node_bin:\$PATH\""
    log "active node: $("$node_bin/node" --version)"
  fi
fi

if [[ -f global.json ]]; then
  sdk=""
  if command -v node >/dev/null 2>&1; then
    sdk="$(node -p "require('./global.json').sdk.version" 2>/dev/null || true)"
  elif command -v jq >/dev/null 2>&1; then
    sdk="$(jq -r '.sdk.version // empty' global.json)"
  else
    log "neither node nor jq is available; cannot read global.json"
    exit 1
  fi
  dotnet_root="$HOME/.dotnet"
  if [[ -n "$sdk" ]]; then
    if [[ -x "$dotnet_root/dotnet" ]] && "$dotnet_root/dotnet" --list-sdks 2>/dev/null | grep -qF "$sdk "; then
      log ".NET SDK $sdk already installed"
    else
      log "installing .NET SDK $sdk"
      installer="$(mktemp)"
      curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-delay 3 \
        https://dot.net/v1/dotnet-install.sh -o "$installer"
      head -c2 "$installer" | grep -q '^#!'
      bash "$installer" --version "$sdk" --install-dir "$dotnet_root"
      rm -f "$installer"
    fi
    if [[ -x "$dotnet_root/dotnet" ]]; then
      export DOTNET_ROOT="$dotnet_root"
      env_line "export DOTNET_ROOT=\"$dotnet_root\""
      env_line "export PATH=\"$dotnet_root:\$PATH\""
      env_line "export DOTNET_CLI_TELEMETRY_OPTOUT=1"
      env_line "export DOTNET_NOLOGO=1"
      log "active dotnet: $("$dotnet_root/dotnet" --version)"
    fi
  else
    log "global.json has no sdk.version; skipping .NET SDK install"
  fi
fi

git_dir="$(git rev-parse --git-dir 2>/dev/null || true)"
if [[ -n "$git_dir" && -f "$git_dir/shallow" ]]; then
  git fetch --quiet --unshallow 2>/dev/null || log "could not unshallow (base-ref diffs may be limited)"
fi
git fetch --quiet origin "+main:refs/remotes/origin/main" 2>/dev/null || log "could not fetch origin/main"

log "environment ready"
