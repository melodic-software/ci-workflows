"""PyPI source type."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass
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


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, _ctx: RunContext
) -> list[Release]:
    return parse_releases(runtime.http_json(f"https://pypi.org/pypi/{source['package']}/json"))


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://pypi.org/project/{source['package']}/{rel.version}/"


def verify(_verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    meta = _meta(rel)
    files = [
        f
        for f in meta.files
        if re.fullmatch(r"[0-9a-f]{64}", f["digests"].get("sha256", ""))
    ]
    if len(files) != len(meta.files):
        raise BumpError(f"PyPI lists a {package} {rel.version} file with no sha256")
    simple = runtime.http_json(
        f"https://pypi.org/simple/{package}/", "application/vnd.pypi.simple.v1+json"
    )
    names = {f["filename"] for f in files}
    listed = {f["filename"]: f for f in simple["files"] if f["filename"] in names}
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
)
