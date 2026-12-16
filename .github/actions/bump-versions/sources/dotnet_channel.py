""".NET release channel (major channel) source type."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, replace
from typing import Any

import runtime
from runtime import UNDATED, BumpError, RunContext, parse_version

from sources.base import RegistryVerifier, Release, SourceType

DOTNET_RELEASES_INDEX = (
    "https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json"
)


@dataclass(frozen=True)
class _DotnetChannelMeta:
    channel: str
    latest_sdk: str
    latest_release_date: str
    release_type: str
    releases_json: str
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
    out: list[Release] = []
    for entry in doc.get("releases-index", []):
        if entry.get("support-phase") not in {"active", "maintenance"}:
            continue
        channel = str(entry.get("channel-version") or "")
        match = re.fullmatch(r"(\d+)\.0", channel)
        latest_sdk = str(entry.get("latest-sdk") or "")
        release_date = str(entry.get("latest-release-date") or "")
        releases_json = str(entry.get("releases.json") or "")
        if (
            not match
            or parse_version(latest_sdk) is None
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", release_date)
            or not releases_json.startswith("https://")
        ):
            continue
        meta = _DotnetChannelMeta(
            channel=channel,
            latest_sdk=latest_sdk,
            latest_release_date=release_date,
            release_type=str(entry.get("release-type") or ""),
            releases_json=releases_json,
        )
        out.append(Release(match.group(1), channel, UNDATED, meta))
    return out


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
    return parse_releases(runtime.http_json(DOTNET_RELEASES_INDEX))


def date_release(_source: dict[str, Any], rel: Release, _ctx: RunContext) -> Release:
    meta = _meta(rel)
    doc = runtime.http_json(meta.releases_json)
    date = ga_date(doc, meta.channel)
    return Release(rel.version, rel.tag, date, replace(meta, releases_doc=doc))


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return (
        "https://github.com/dotnet/core/blob/main/release-notes/"
        f"{_meta(rel).channel}/README.md"
    )


def verify(_verifier: RegistryVerifier, _source: dict[str, Any], rel: Release) -> str:
    meta = _meta(rel)
    doc = meta.releases_doc or runtime.http_json(meta.releases_json)
    target = meta.latest_sdk
    hashed = 0
    for item in doc.get("releases", []):
        sdks = [item["sdk"]] if isinstance(item.get("sdk"), dict) else []
        sdks += [s for s in item.get("sdks", []) if isinstance(s, dict)]
        for sdk in sdks:
            if sdk.get("version") != target:
                continue
            hashed = sum(
                1
                for f in sdk.get("files", [])
                if re.fullmatch(r"[0-9a-fA-F]{128}", str(f.get("hash") or ""))
            )
            if hashed:
                break
        if hashed:
            break
    if not hashed:
        raise BumpError(
            f"dotnet channel {meta.channel} releases.json has no SHA-512 digests for SDK {target}"
        )
    kind = f" ({meta.release_type})" if meta.release_type else ""
    return (
        f"builds.dotnet.microsoft.com {meta.channel}{kind}: SDK {target} "
        f"listed in releases.json with {hashed} SHA-512 file digests"
    )


SOURCE = SourceType(
    name="dotnet-channel",
    list=list_releases,
    url=release_url,
    date=date_release,
    verify=verify,
)
