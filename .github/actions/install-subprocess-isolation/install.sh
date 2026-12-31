#!/usr/bin/env bash
set -uo pipefail

have() { command -v bwrap >/dev/null && command -v socat >/dev/null; }

if [[ "${INSTALL_BWRAP:-true}" == "true" ]]; then
  if command -v apt-get >/dev/null && ! have; then
    deadline=$((SECONDS + ${BUDGET_SECONDS:-540}))
    left() {
      local remaining=$((deadline - SECONDS))
      echo $((remaining < $1 ? remaining : $1))
    }
    apt_get() {
      local secs
      secs=$(left 180)
      [[ $secs -gt 0 ]] || return 1
      sudo timeout -k 2 "$secs" apt-get -o DPkg::Lock::Timeout=60 "$@"
    }
    apt_install() { apt_get install -y --no-install-recommends bubblewrap socat; }
    repair() {
      local secs
      secs=$(left 40)
      [[ $secs -gt 0 ]] || return 0
      sudo timeout -k 2 "$secs" dpkg --configure -a || true
    }
    echo "$(date -u +%T) installing bubblewrap and socat from the image's package lists"
    apt_install || repair
    for i in 1 2 3; do
      have && break
      [[ $SECONDS -lt $deadline ]] || break
      echo "$(date -u +%T) refreshing the package lists, attempt $i"
      apt_get update -qq && apt_install && break
      repair
      if [[ $i -lt 3 ]] && ((deadline - SECONDS > i * 10)); then
        sleep $((i * 10))
      fi
    done
  fi

  if [[ ${RUNNER_HOSTING:-} == github-hosted || ${REMOVE_SUDO:-false} == true ]] &&
    [[ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  fi
  if ! have; then
    echo "::error::bubblewrap or socat is not installed; Claude Code cannot scrub its subprocess environment"
    exit 1
  fi
fi

[[ ${REMOVE_SUDO:-false} == true ]] || exit 0
# Why: agents reach the open web. A self-hosted runner may need its own network, for example for DNS.
if [[ ${RUNNER_HOSTING:-} == github-hosted ]] &&
  ! sudo bash "${BASH_SOURCE[0]%/*}/block-private-addresses.sh" "$(id -u)"; then
  echo "::error::cannot block the runner's private network"
  exit 1
fi
sock=/var/run/docker.sock
if [[ -e $sock ]]; then
  sudo chmod 600 "$sock"
fi
principals=(ALL "$(id -un)" "#$(id -u)")
for group in $(id -Gn); do principals+=("%$group"); done
for gid in $(id -G); do principals+=("%#$gid"); done
sudo bash "${BASH_SOURCE[0]%/*}/drop-sudo-grants.sh" /etc "${principals[@]}"
sudo -n rm -f /etc/sudoers.d/runner 2>/dev/null
if sudo -n true 2>/dev/null; then
  echo "::error::sudo still works for the runner user"
  exit 1
fi
if [[ -e $sock ]] && { [[ -r $sock ]] || [[ -w $sock ]]; }; then
  echo "::error::the docker socket is still open to the runner user"
  exit 1
fi
