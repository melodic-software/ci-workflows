"""NuGet registration source type."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any

import runtime
from runtime import BumpError, RunContext, nupkg_hash_matches, parse_date, parse_version

from sources.base import RegistryVerifier, Release, SourceType

NUGET_REGISTRATION = "https://api.nuget.org/v3/registration5-semver1"


@dataclass(frozen=True)
class _NuGetMeta:
    catalog: str
    nupkg: str


def _meta(rel: Release) -> _NuGetMeta:
    if not isinstance(rel.meta, _NuGetMeta):
        raise BumpError(f"nuget release {rel.version} is missing its catalog metadata")
    return rel.meta


def parse_releases(pages: list[dict[str, Any]]) -> list[Release]:
    """Listed, non-prerelease registration leaves dated by `published`."""
    out: list[Release] = []
    for page in pages:
        for leaf in page.get("items", []):
            entry = leaf["catalogEntry"]
            version = entry["version"]
            if entry.get("listed") is False or parse_version(version) is None:
                continue
            meta = _NuGetMeta(catalog=entry["@id"], nupkg=leaf["packageContent"])
            out.append(Release(version, version, parse_date(entry["published"]), meta))
    return out


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, _ctx: RunContext
) -> list[Release]:
    index = runtime.http_json(
        f"{NUGET_REGISTRATION}/{source['package'].lower()}/index.json"
    )
    # A large registration links its pages instead of inlining their leaves:
    # https://learn.microsoft.com/en-us/nuget/api/registration-base-url-resource#registration-pages-and-leaves
    pages = [p if "items" in p else runtime.http_json(p["@id"]) for p in index["items"]]
    return parse_releases(pages)


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://www.nuget.org/packages/{source['package']}/{rel.version}"


def verify(verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    meta = _meta(rel)
    leaf = runtime.http_json(meta.catalog)
    package_hash, algo = leaf.get("packageHash"), leaf.get("packageHashAlgorithm")
    if not package_hash or not algo:
        raise BumpError(f"NuGet lists no packageHash for {package} {rel.version}")
    nupkg = verifier.download(meta.nupkg)
    if not nupkg_hash_matches(nupkg.read_bytes(), package_hash, algo):
        raise BumpError(
            f"{package} {rel.version} .nupkg does not match its packageHash"
        )
    return f"NuGet: the .nupkg matches its catalog {algo} packageHash"


SOURCE = SourceType(
    name="nuget",
    list=list_releases,
    url=release_url,
    verify=verify,
    ecosystem="nuget",
)
