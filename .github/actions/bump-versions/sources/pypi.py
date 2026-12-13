"""PyPI source type."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from typing import Any

import runtime
from runtime import BumpError, RunContext, parse_date, parse_version

from sources.base import RegistryVerifier, Release, SourceType


@dataclass(frozen=True)
class _PyPIMeta:
    files: tuple[dict[str, Any], ...]


def _meta(rel: Release) -> _PyPIMeta:
    if not isinstance(rel.meta, _PyPIMeta):
        raise BumpError(f"pypi release {rel.version} is missing its file metadata")
    return rel.meta


def parse_releases(doc: dict[str, Any]) -> list[Release]:
    """PyPI JSON `releases`: dated by the first upload, yanked files and versions dropped."""
    out: list[Release] = []
    for version, files in doc.get("releases", {}).items():
        live = [f for f in files if not f.get("yanked")]
        if not live or parse_version(version) is None:
            continue
        date = min(parse_date(f["upload_time_iso_8601"]) for f in live)
        out.append(Release(version, version, date, _PyPIMeta(files=tuple(live))))
    return out


@dataclass
class _PyPIState:
    """One run's PyPI reads per package: JSON API `releases` and simple API files by name."""

    releases: dict[str, Any] = field(default_factory=dict)
    simple: dict[str, dict[str, dict[str, Any]]] = field(default_factory=dict)


def _state(ctx: RunContext) -> _PyPIState:
    return ctx.state("pypi", _PyPIState)


def simple_files(package: str, ctx: RunContext) -> dict[str, dict[str, Any]]:
    """The simple API's files for package by filename, read once per run."""
    state = _state(ctx)
    if package not in state.simple:
        simple = runtime.http_json(
            f"https://pypi.org/simple/{package}/", "application/vnd.pypi.simple.v1+json"
        )
        state.simple[package] = {f["filename"]: f for f in simple["files"]}
    return state.simple[package]


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, ctx: RunContext
) -> list[Release]:
    doc = runtime.http_json(f"https://pypi.org/pypi/{source['package']}/json")
    _state(ctx).releases[source["package"]] = doc.get("releases", {})
    return parse_releases(doc)


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://pypi.org/project/{source['package']}/{rel.version}/"


def provenance_changes(
    source: dict[str, Any], current: str, rel: Release, ctx: RunContext
) -> list[dict[str, str]]:
    """Fewer of the chosen release's files carry a PEP 740 attestation than the pin's: from
    all to some or none, or from some to none, so the bump waits for review. So does a release
    whose pin PyPI no longer lists, or lists with no file left unyanked, since what the pin
    carried cannot be read."""
    package = source["package"]
    releases = _state(ctx).releases.get(package, {})
    if not releases:
        return []
    pinned = [f["filename"] for f in releases.get(current) or [] if not f.get("yanked")]
    chosen = [f["filename"] for f in _meta(rel).files]
    files = simple_files(package, ctx)

    def attested(names: list[str]) -> tuple[int, str]:
        """0 for no attested file, 1 for some, 2 for all; and how many of how many."""
        n = sum(1 for name in names if files.get(name, {}).get("provenance"))
        level = 0 if n == 0 else 2 if n == len(names) else 1
        return level, f"{n} of {len(names)} files"

    if not pinned:
        why = "not listed" if current not in releases else "has no unyanked file"
        old = f"unknown ({current} {why})"
        return [
            {"field": "Provenance attestation", "old": old, "new": attested(chosen)[1]}
        ]
    old, new = attested(pinned), attested(chosen)
    if new[0] < old[0]:
        return [{"field": "Provenance attestation", "old": old[1], "new": new[1]}]
    return []


def verify(verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    meta = _meta(rel)
    files = [
        f
        for f in meta.files
        if re.fullmatch(r"[0-9a-f]{64}", f["digests"].get("sha256", ""))
    ]
    if len(files) != len(meta.files):
        raise BumpError(f"PyPI lists a {package} {rel.version} file with no sha256")
    simple = simple_files(package, verifier.ctx)
    names = {f["filename"] for f in files}
    listed = {name: f for name, f in simple.items() if name in names}
    for f in files:
        if (
            listed.get(f["filename"], {}).get("hashes", {}).get("sha256")
            != f["digests"]["sha256"]
        ):
            raise BumpError(f"PyPI's JSON and simple APIs disagree on {f['filename']}")
    attested = sum(1 for f in listed.values() if f.get("provenance"))
    return (
        f"PyPI: {len(files)} files, each with a sha256 the JSON and simple APIs agree on; "
        f"{attested} with a PEP 740 attestation. The pin carries no hash, so the digest is "
        "checked at bump time only"
    )


SOURCE = SourceType(
    name="pypi",
    list=list_releases,
    url=release_url,
    verify=verify,
    changes=provenance_changes,
    ecosystem="pip",
)
