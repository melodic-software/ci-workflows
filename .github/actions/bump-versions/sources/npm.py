"""npm registry source type."""

from __future__ import annotations

import base64
import datetime as dt
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import runtime
from runtime import BumpError, RunContext, parse_date, parse_version

from sources.base import RegistryVerifier, Release, SourceType

NPM_REGISTRY = "https://registry.npmjs.org"


@dataclass(frozen=True)
class _NpmMeta:
    dist: dict[str, Any]


def _meta(rel: Release) -> _NpmMeta:
    if not isinstance(rel.meta, _NpmMeta):
        raise BumpError(f"npm release {rel.version} is missing its dist metadata")
    return rel.meta


def signed_message(name: str, version: str, integrity: str) -> bytes:
    """What the npm registry signs for a version: `<name>@<version>:<integrity>`."""
    return f"{name}@{version}:{integrity}".encode()


def parse_releases(doc: dict[str, Any]) -> list[Release]:
    """npm packument versions dated by `time`, deprecated versions dropped."""
    times = doc.get("time", {})
    out: list[Release] = []
    for version, meta in doc.get("versions", {}).items():
        if meta.get("deprecated") or version not in times:
            continue
        if parse_version(version) is not None:
            dist = meta.get("dist") if isinstance(meta.get("dist"), dict) else {}
            out.append(
                Release(
                    version, version, parse_date(times[version]), _NpmMeta(dist=dist)
                )
            )
    return out


def _versions(ctx: RunContext) -> dict[str, dict[str, Any]]:
    """Each package's packument `versions`, as list_releases read them this run."""
    return ctx.state("npm", dict)


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, ctx: RunContext
) -> list[Release]:
    url = f"{NPM_REGISTRY}/{quote(source['package'], safe='@')}"
    doc = runtime.http_json(url)
    _versions(ctx)[source["package"]] = doc.get("versions", {})
    return parse_releases(doc)


def provenance_changes(
    source: dict[str, Any], current: str, rel: Release, ctx: RunContext
) -> list[dict[str, str]]:
    """A provenance attestation the pinned version carried and the chosen one lacks.

    A release without the provenance its predecessor had may have been published outside the
    project's own build, as with a stolen token, so the bump waits for review. So does one
    whose pin the registry no longer lists, since what the pin carried cannot be read.
    """
    versions = _versions(ctx).get(source["package"], {})
    has = bool(_meta(rel).dist.get("attestations"))
    if versions and current not in versions:
        old = f"unknown ({current} not listed)"
        new = "present" if has else "absent"
        return [{"field": "Provenance attestation", "old": old, "new": new}]
    dist = (versions.get(current) or {}).get("dist")
    had = isinstance(dist, dict) and bool(dist.get("attestations"))
    if had and not has:
        return [{"field": "Provenance attestation", "old": "present", "new": "absent"}]
    return []


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://www.npmjs.com/package/{source['package']}/v/{rel.version}"


def verify(verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    dist = _meta(rel).dist
    integrity = dist.get("integrity", "")
    if not integrity.startswith("sha512-"):
        raise BumpError(
            f"npm lists no sha512 dist.integrity for {package}@{rel.version}"
        )
    keys: dict[str, str] = verifier.policy["npmRegistryKeys"]
    sigs = [s for s in dist.get("signatures", []) if s.get("keyid") in keys]
    if not sigs:
        raise BumpError(
            f"{package}@{rel.version} carries no signature by a committed npm key"
        )
    message = verifier.work / "npm-message"
    message.write_bytes(signed_message(package, rel.version, integrity))
    for i, sig in enumerate(sigs):
        pem = verifier.work / f"npm-key-{i}.pem"
        pem.write_text(
            f"-----BEGIN PUBLIC KEY-----\n{keys[sig['keyid']]}\n-----END PUBLIC KEY-----\n",
            encoding="utf-8",
        )
        der = verifier.work / f"npm-sig-{i}.der"
        der.write_bytes(base64.b64decode(sig["sig"]))
        proc = runtime.run_raw(
            [
                "openssl",
                "dgst",
                "-sha256",
                "-verify",
                str(pem),
                "-signature",
                str(der),
                str(message),
            ]
        )
        if proc.returncode != 0:
            raise BumpError(
                f"{package}@{rel.version} registry signature {sig['keyid']} fails"
            )
    attested = (
        "a provenance attestation"
        if dist.get("attestations")
        else "no provenance attestation"
    )
    return (
        f"npm: dist.integrity {integrity[:19]}..., registry signature verified against "
        f"{sigs[0]['keyid']}; {attested}"
    )


SOURCE = SourceType(
    name="npm",
    list=list_releases,
    url=release_url,
    verify=verify,
    changes=provenance_changes,
    ecosystem="npm",
    checks_signature=True,
)
