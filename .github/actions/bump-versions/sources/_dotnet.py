"""Microsoft's .NET releases index, shared by the .NET source types."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

import runtime
from runtime import parse_version

DOTNET_RELEASES_INDEX = (
    "https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json"
)


@dataclass(frozen=True)
class DotnetChannel:
    """One supported stable channel of releases-index.json."""

    channel: str
    latest_sdk: str
    release_type: str
    releases_json: str


def read_index() -> dict[str, Any]:
    doc: dict[str, Any] = runtime.http_json(DOTNET_RELEASES_INDEX)
    return doc


def supported_channels(doc: dict[str, Any]) -> list[DotnetChannel]:
    """The index's supported X.0 channels whose latest SDK is a stable version."""
    out: list[DotnetChannel] = []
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
        release_type = str(entry.get("release-type") or "")
        out.append(DotnetChannel(channel, latest_sdk, release_type, releases_json))
    return out


def release_notes_url(channel: str) -> str:
    return f"https://github.com/dotnet/core/blob/main/release-notes/{channel}/README.md"
