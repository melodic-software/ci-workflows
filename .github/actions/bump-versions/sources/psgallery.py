"""PowerShell Gallery (OData v2) source type."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any
from xml.etree import ElementTree

import runtime
from runtime import BumpError, RunContext, nupkg_hash_matches

from sources.base import RegistryVerifier, Release, SourceType

PSGALLERY = "https://www.powershellgallery.com/api/v2"
ATOM = "{http://www.w3.org/2005/Atom}"
ODATA_D = "{http://schemas.microsoft.com/ado/2007/08/dataservices}"
ODATA_M = "{http://schemas.microsoft.com/ado/2007/08/dataservices/metadata}"


@dataclass(frozen=True)
class _PSGalleryMeta:
    package_hash: str
    algo: str


def _meta(rel: Release) -> _PSGalleryMeta:
    if not isinstance(rel.meta, _PSGalleryMeta):
        raise BumpError(f"psgallery release {rel.version} is missing its hash metadata")
    return rel.meta


def parse_page(xml_text: str) -> tuple[list[Release], str | None]:
    """Listed, non-prerelease versions of one OData page, and the next page's URL."""
    upper = xml_text.upper()
    if "<!DOCTYPE" in upper or "<!ENTITY" in upper:
        raise BumpError(
            "PSGallery OData response contains disallowed DTD/entity markup"
        )
    root = ElementTree.fromstring(xml_text)  # noqa: S314 -- stdlib-only engine; DTD and entity markup rejected above
    out: list[Release] = []
    for entry in root.iter(f"{ATOM}entry"):
        props = entry.find(f"{ODATA_M}properties")
        if props is None:
            continue

        def prop(key: str, props: ElementTree.Element = props) -> str:
            return (props.findtext(f"{ODATA_D}{key}") or "").strip()

        published = prop("Published")
        if prop("IsPrerelease") == "true" or not published:
            continue
        date = dt.datetime.fromisoformat(published).replace(tzinfo=dt.UTC)
        if date.year < 2000:
            continue
        meta = _PSGalleryMeta(
            package_hash=prop("PackageHash"),
            algo=prop("PackageHashAlgorithm"),
        )
        version = prop("NormalizedVersion") or prop("Version")
        out.append(Release(version, version, date, meta))
    nxt = next(
        (ln.get("href") for ln in root.iter(f"{ATOM}link") if ln.get("rel") == "next"),
        None,
    )
    return out, nxt


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, _ctx: RunContext
) -> list[Release]:
    out: list[Release] = []
    url: str | None = (
        f"{PSGALLERY}/FindPackagesById()?id='{source['package']}'"
        "&$orderby=Published%20desc"
    )
    while url:
        page, url = parse_page(runtime.http_text(url))
        out += page
    return out


def release_url(source: dict[str, Any], rel: Release) -> str:
    return (
        f"https://www.powershellgallery.com/packages/{source['package']}/{rel.version}"
    )


def verify(verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    meta = _meta(rel)
    if not meta.package_hash or not meta.algo:
        raise BumpError(f"PSGallery lists no PackageHash for {package} {rel.version}")
    nupkg = verifier.download(f"{PSGALLERY}/package/{package}/{rel.version}")
    if not nupkg_hash_matches(nupkg.read_bytes(), meta.package_hash, meta.algo):
        raise BumpError(
            f"{package} {rel.version} .nupkg does not match its PackageHash"
        )
    return f"PSGallery: the .nupkg matches its {meta.algo} PackageHash"


SOURCE = SourceType(
    name="psgallery",
    list=list_releases,
    url=release_url,
    verify=verify,
)
