#!/usr/bin/env bash
set -euo pipefail

: "${URL:?install-release: URL is required}"
: "${SHA256:?install-release: SHA256 is required}"
: "${BIN:?install-release: BIN is required}"
: "${RUNNER_TEMP:?install-release: RUNNER_TEMP is required}"
: "${GITHUB_PATH:?install-release: GITHUB_PATH is required}"
: "${RUNNER_OS:?install-release: RUNNER_OS is required}"
: "${RUNNER_ARCH:?install-release: RUNNER_ARCH is required}"

if [[ "$RUNNER_OS" == Linux && ("$RUNNER_ARCH" == X64 || "$RUNNER_ARCH" == ARM64) ]]; then
  :
elif [[ "$RUNNER_OS" == Windows && "$RUNNER_ARCH" == X64 ]]; then
  :
else
  echo "install-release: only GitHub Actions Linux X64, Linux ARM64, and Windows X64 runners are supported" >&2
  exit 2
fi

if [[ "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == ARM64 ]]; then
  if [[ -n "${URL_ARM64:-}" || -n "${SHA256_ARM64:-}" ]]; then
    if [[ -z "${URL_ARM64:-}" || -z "${SHA256_ARM64:-}" ]]; then
      echo "install-release: URL_ARM64 and SHA256_ARM64 must be set together" >&2
      exit 2
    fi
    URL="$URL_ARM64"
    SHA256="$SHA256_ARM64"
    if [[ -n "${ARCHIVE_MEMBER_ARM64:-}" ]]; then
      ARCHIVE_MEMBER="$ARCHIVE_MEMBER_ARM64"
    fi
  fi
fi

member="${ARCHIVE_MEMBER:-}"
strip="${STRIP_COMPONENTS:-0}"
version_cmd="${VERSION_CMD:---version}"

if [[ ! "$SHA256" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo "install-release: SHA256 must be exactly 64 hexadecimal characters" >&2
  exit 2
fi
case "$BIN" in
  . | .. | */* | *\\*)
    echo "install-release: BIN must be a filename, not a path" >&2
    exit 2
    ;;
  *) ;;
esac
if [[ ! "$strip" =~ ^[0-9]+$ ]]; then
  echo "install-release: STRIP_COMPONENTS must be a non-negative integer" >&2
  exit 2
fi
if [[ -n "$member" ]]; then
  case "/$member/" in
    //* | */../*)
      echo "install-release: ARCHIVE_MEMBER must be a relative path without '..'" >&2
      exit 2
      ;;
    *) ;;
  esac
fi

runtime_root="${RUNNER_TEMP%/}/ci-workflows"
bin_dir="$runtime_root/bin"
install -d -m 0755 -- "$bin_dir"

append_github_path() {
  local path_entry="$bin_dir"
  if [[ "$RUNNER_OS" == Windows ]] && command -v cygpath >/dev/null 2>&1; then
    path_entry="$(cygpath -w "$bin_dir")"
  fi
  if [[ ":${PATH:-}:" != *":${bin_dir}:"* && ":${PATH:-}:" != *":${path_entry}:"* ]] &&
    { [[ ! -f "$GITHUB_PATH" ]] || ! grep -Fqx -- "$path_entry" "$GITHUB_PATH"; }; then
    printf '%s\n' "$path_entry" >>"$GITHUB_PATH"
  fi
}

cache_dir="${ASSET_CACHE_DIR:-}"
destination="$bin_dir/$BIN"
marker="$bin_dir/.${BIN}.sha256"
if [[ -n "$cache_dir" && -x "$destination" && -f "$marker" ]] &&
  [[ "$(cat -- "$marker" 2>/dev/null || true)" == "$SHA256" ]]; then
  append_github_path
  "$destination" "$version_cmd"
  exit 0
fi

umask 077
work="$(mktemp -d "$runtime_root/install-${BIN}.XXXXXXXX")"
active_tmp=""
cleanup() {
  local status=$?
  trap - EXIT
  [[ -z "$active_tmp" ]] || rm -f -- "$active_tmp" || true
  rm -rf -- "$work" || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

atomic_install_file() {
  local mode="$1" src="$2" dest="$3"
  local dest_dir="." dest_base="${dest##*/}" tmp
  if [[ "$dest" == */* ]]; then
    dest_dir="${dest%/*}"
  fi
  tmp="$(mktemp "${dest_dir}/.${dest_base}.tmp.XXXXXXXX")"
  active_tmp="$tmp"
  if ! cp -- "$src" "$tmp" ||
    ! chmod "$mode" -- "$tmp" ||
    ! mv -f -- "$tmp" "$dest"; then
    rm -f -- "$tmp"
    active_tmp=""
    return 1
  fi
  active_tmp=""
}

asset="$work/asset"
cached_asset=""
if [[ -n "$cache_dir" ]]; then
  install -d -m 0755 -- "$cache_dir"
  cached_asset="$cache_dir/asset"
fi

if [[ -n "$cached_asset" && -f "$cached_asset" ]] &&
  printf '%s  %s\n' "$SHA256" "$cached_asset" | sha256sum -c - >/dev/null 2>&1; then
  cp -- "$cached_asset" "$asset"
else
  curl -q --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' \
    --connect-timeout 10 --max-time 120 \
    --retry 8 --retry-all-errors --retry-max-time 300 \
    --output "$asset" -- "$URL"
  printf '%s  %s\n' "$SHA256" "$asset" | sha256sum -c -
  if [[ -n "$cached_asset" ]]; then
    atomic_install_file 0644 "$asset" "$cached_asset"
  fi
fi
printf '%s  %s\n' "$SHA256" "$asset" | sha256sum -c -

if [[ -z "$member" ]]; then
  src="$asset"
else
  extract_root="$work/extract"
  mkdir -- "$extract_root"
  if [[ "${ARCHIVE_FORMAT:-}" == zip || "$URL" == *.zip || "$URL" == *.zip\?* ]]; then
    if command -v unzip >/dev/null 2>&1; then
      unzip -q -o -- "$asset" "$member" -d "$extract_root"
      src="$extract_root/$member"
    elif py="$(command -v python3 2>/dev/null || command -v python 2>/dev/null)"; then
      src="$extract_root/$BIN"
      zip_in="$asset"
      zip_out="$src"
      if [[ "$RUNNER_OS" == Windows ]] && command -v cygpath >/dev/null 2>&1; then
        zip_in="$(cygpath -w "$asset")"
        zip_out="$(cygpath -w "$src")"
      fi
      "$py" -c 'import shutil, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
  info = z.getinfo(sys.argv[2])
  if ((info.external_attr >> 16) & 0o170000) == 0o120000:
    raise SystemExit("symlink member rejected")
  with z.open(info) as s, open(sys.argv[3], "wb") as d:
    shutil.copyfileobj(s, d)' "$zip_in" "$member" "$zip_out"
    elif [[ "$RUNNER_OS" == Windows ]] && command -v powershell.exe >/dev/null 2>&1; then
      zip_asset="$work/asset.zip"
      cp -- "$asset" "$zip_asset"
      powershell.exe -NoProfile -Command "Expand-Archive -LiteralPath '$(cygpath -w "$zip_asset")' -DestinationPath '$(cygpath -w "$extract_root")' -Force"
      src="$extract_root/$member"
    else
      echo "install-release: unzip or python is required to extract .zip archives" >&2
      exit 2
    fi
  else
    tar -xzf "$asset" -C "$extract_root" \
      --strip-components="$strip" -- "$member"
    src_rel="$member"
    for ((i = 0; i < strip; i++)); do
      src_rel="${src_rel#*/}"
    done
    src="$extract_root/$src_rel"
  fi
  if [[ ! -f "$src" || -L "$src" ]]; then
    echo "install-release: archive member did not produce a regular file" >&2
    exit 2
  fi
fi

atomic_install_file 0755 "$src" "$destination"
if [[ -n "$cache_dir" ]]; then
  printf '%s\n' "$SHA256" >"$work/sha256"
  atomic_install_file 0644 "$work/sha256" "$marker"
fi
append_github_path

"$destination" "$version_cmd"
