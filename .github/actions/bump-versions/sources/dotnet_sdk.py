""".NET SDK release source type."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass
from typing import Any, cast

import runtime
from runtime import BumpError, RunContext, parse_version

from sources.base import Release, SourceType

DOTNET_RELEASES_INDEX = (
    "https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json"
)


@dataclass(frozen=True)
class _DotnetSdkMeta:
    channel: str


def _meta(rel: Release) -> _DotnetSdkMeta:
    if not isinstance(rel.meta, _DotnetSdkMeta):
        raise BumpError(
            f"dotnet-sdk release {rel.version} is missing its channel metadata"
        )
    return rel.meta


def _supported_channels(doc: dict[str, Any]) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for entry in doc.get("releases-index", []):
        if entry.get("support-phase") not in {"active", "maintenance"}:
            continue
        channel = str(entry.get("channel-version") or "")
        latest_sdk = str(entry.get("latest-sdk") or "")
        release_date = str(entry.get("latest-release-date") or "")
        releases_json = str(entry.get("releases.json") or "")
        if (
            not re.fullmatch(r"\d+\.0", channel)
            or parse_version(latest_sdk) is None
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", release_date)
            or not releases_json.startswith("https://")
        ):
            continue
        out.append((channel, releases_json))
    return out


def parse_releases(doc: dict[str, Any], channel: str) -> list[Release]:
    """Stable SDK versions in one channel's releases.json, dated by their runtime release."""
    out: list[Release] = []
    for item in doc.get("releases", []):
        date = str(item.get("release-date") or "")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            continue
        entries = list(cast("list[dict[str, Any]]", item.get("sdks") or []))
        entries.append(cast("dict[str, Any]", item.get("sdk") or {}))
        sdks = {str(s.get("version") or "") for s in entries}
        released = dt.datetime.fromisoformat(f"{date}T00:00:00+00:00")
        meta = _DotnetSdkMeta(channel=channel)
        out += [
            Release(v, v, released, meta)
            for v in sorted(sdks)
            if parse_version(v) is not None
        ]
    return out


def list_releases(
    _source: dict[str, Any],
    _policy: dict[str, Any],
    _now: dt.datetime,
    _ctx: RunContext,
) -> list[Release]:
    """Every stable SDK of each supported channel, from each channel's releases.json."""
    out: list[Release] = []
    for channel, releases_json in _supported_channels(
        runtime.http_json(DOTNET_RELEASES_INDEX)
    ):
        doc = runtime.http_json(releases_json)
        out += parse_releases(doc, channel)
    return out


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return (
        "https://github.com/dotnet/core/blob/main/release-notes/"
        f"{_meta(rel).channel}/README.md"
    )


SOURCE = SourceType(
    name="dotnet-sdk",
    list=list_releases,
    url=release_url,
)
