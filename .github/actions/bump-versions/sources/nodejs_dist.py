"""Node.js LTS (nodejs.org/dist) source type."""

from __future__ import annotations

import datetime as dt
from pathlib import Path
from typing import Any

import runtime
from runtime import (
    BumpError,
    RunContext,
    file_digest,
    lookup_sum,
    parse_date,
    parse_sums,
    parse_version,
)

from sources.base import RegistryVerifier, Release, SourceType

NODE_DIST = "https://nodejs.org/dist"
RELEASE_KEYRING = (
    Path(__file__).resolve().parents[2] / "setup-pinned-node" / "pubring.kbx.hex"
)
LINUX_ARCHITECTURES = ("x64", "arm64")


def parse_releases(index: list[dict[str, Any]]) -> list[Release]:
    """The LTS releases of nodejs.org's index.json, dated by their release day."""
    out: list[Release] = []
    for entry in index:
        tag = str(entry["version"])
        version = tag.removeprefix("v")
        if entry["lts"] and parse_version(version):
            date = parse_date(f"{entry['date']}T00:00:00+00:00")
            out.append(Release(version, tag, date))
    return out


def list_releases(
    _source: dict[str, Any],
    _policy: dict[str, Any],
    _now: dt.datetime,
    _ctx: RunContext,
) -> list[Release]:
    return parse_releases(runtime.http_json(f"{NODE_DIST}/index.json"))


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return f"https://nodejs.org/en/blog/release/{rel.tag}"


def verify(verifier: RegistryVerifier, _source: dict[str, Any], rel: Release) -> str:
    """SHASUMS256.txt is signed by a key of the keyring setup-pinned-node installs Node with,
    and its checksums match the archives that action downloads."""
    base = f"{NODE_DIST}/{rel.tag}"
    sums_file = verifier.download(f"{base}/SHASUMS256.txt")
    signature = verifier.download(f"{base}/SHASUMS256.txt.sig")
    keyring = verifier.work / "node-release-keys.kbx"
    keyring.write_bytes(bytes.fromhex(RELEASE_KEYRING.read_text(encoding="ascii")))
    checked = runtime.run_raw(
        ["gpgv", "--keyring", str(keyring), str(signature), str(sums_file)]
    )
    if checked.returncode != 0:
        raise BumpError(
            f"{base}/SHASUMS256.txt is not signed by a key in"
            f" .github/actions/setup-pinned-node/{RELEASE_KEYRING.name}. If Node.js added a"
            " release key, update that keyring from https://github.com/nodejs/release-keys;"
            " skipping the signature check is not a fix"
        )
    sums = parse_sums(sums_file.read_text(encoding="utf-8"))
    for arch in LINUX_ARCHITECTURES:
        name = f"node-{rel.tag}-linux-{arch}.tar.gz"
        archive = verifier.download(f"{base}/{name}")
        if file_digest(archive, "sha256") != lookup_sum(sums, name, "sha256"):
            raise BumpError(
                f"{base}/{name} does not match SHASUMS256.txt. Run the bump again in case"
                " the download was damaged. If it fails again, leave the current version in"
                " place and report the release at https://github.com/nodejs/node/issues;"
                " skipping the archive check is not a fix"
            )
    return (
        "nodejs.org LTS release; SHASUMS256.txt is signed by a Node.js release key and"
        f" matches the linux {' and '.join(LINUX_ARCHITECTURES)} archives"
    )


SOURCE = SourceType(
    name="nodejs-dist",
    list=list_releases,
    url=release_url,
    verify=verify,
    checks_signature=True,
)
