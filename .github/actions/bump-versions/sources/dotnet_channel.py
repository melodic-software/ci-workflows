""".NET release channel (major channel) source type."""

from __future__ import annotations

import datetime as dt
import re
from collections.abc import Iterator
from dataclasses import dataclass, replace
from typing import Any

import runtime
from runtime import UNDATED, BumpError, RunContext, parse_version

from sources._dotnet import (
    DotnetChannel,
    read_index,
    release_notes_url,
    supported_channels,
)
from sources.base import RegistryVerifier, Release, SourceType


@dataclass(frozen=True)
class _DotnetChannelMeta:
    index: DotnetChannel
    releases_doc: dict[str, Any] | None = None


def _meta(rel: Release) -> _DotnetChannelMeta:
    if not isinstance(rel.meta, _DotnetChannelMeta):
        raise BumpError(
            f"dotnet-channel release {rel.version} is missing its channel metadata"
        )
    return rel.meta


def parse_releases(doc: dict[str, Any]) -> list[Release]:
    """Supported stable .NET channels from Microsoft's releases-index.json, emitted by major.

    Undated until date_tags reads each newer channel's GA release date from releases.json,
    because latest-release-date in releases-index.json advances on every monthly servicing patch.
    """
    return [
        Release(
            entry.channel.removesuffix(".0"),
            entry.channel,
            UNDATED,
            _DotnetChannelMeta(entry),
        )
        for entry in supported_channels(doc)
    ]


def ga_date(doc: dict[str, Any], channel: str) -> dt.datetime:
    """Earliest stable (non-preview) release-date in a channel's releases.json."""
    dates = [
        dt.datetime.fromisoformat(f"{item['release-date']}T00:00:00+00:00")
        for item in doc.get("releases", [])
        if parse_version(str(item.get("release-version") or "")) is not None
        and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(item.get("release-date") or ""))
    ]
    if not dates:
        raise BumpError(
            f"dotnet channel {channel} releases.json lists no dated stable releases"
        )
    return min(dates)


def list_releases(
    _source: dict[str, Any],
    _policy: dict[str, Any],
    _now: dt.datetime,
    _ctx: RunContext,
) -> list[Release]:
    return parse_releases(read_index())


def date_release(_source: dict[str, Any], rel: Release, _ctx: RunContext) -> Release:
    meta = _meta(rel)
    doc = runtime.http_json(meta.index.releases_json)
    date = ga_date(doc, meta.index.channel)
    return replace(rel, date=date, meta=replace(meta, releases_doc=doc))


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return release_notes_url(_meta(rel).index.channel)


def _sdk_entries(doc: dict[str, Any]) -> Iterator[dict[str, Any]]:
    for item in doc.get("releases", []):
        sdks = [item.get("sdk")]
        sdks += item.get("sdks", [])
        yield from (sdk for sdk in sdks if isinstance(sdk, dict))


def _sha512_count(sdk: dict[str, Any]) -> int:
    return sum(
        1
        for f in sdk.get("files", [])
        if re.fullmatch(r"[0-9a-fA-F]{128}", str(f.get("hash") or ""))
    )


def verify(_verifier: RegistryVerifier, _source: dict[str, Any], rel: Release) -> str:
    meta = _meta(rel)
    index = meta.index
    doc = meta.releases_doc or runtime.http_json(index.releases_json)
    target = index.latest_sdk
    counts = (
        _sha512_count(sdk) for sdk in _sdk_entries(doc) if sdk.get("version") == target
    )
    hashed = next((count for count in counts if count), 0)
    if not hashed:
        raise BumpError(
            f"dotnet channel {index.channel} releases.json has no SHA-512 digests for SDK {target}"
        )
    kind = f" ({index.release_type})" if index.release_type else ""
    return (
        f"builds.dotnet.microsoft.com {index.channel}{kind}: SDK {target} "
        f"listed in releases.json with {hashed} SHA-512 file digests"
    )


SOURCE = SourceType(
    name="dotnet-channel",
    list=list_releases,
    url=release_url,
    date=date_release,
    verify=verify,
)
