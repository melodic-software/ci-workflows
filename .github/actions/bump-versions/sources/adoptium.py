"""Eclipse Temurin (Adoptium API) source type."""

from __future__ import annotations

import datetime as dt
from typing import Any
from urllib.parse import quote, urlencode

import runtime
from runtime import RunContext, parse_date, parse_version

from sources.base import Release, SourceType

ADOPTIUM_API = "https://api.adoptium.net/v3"


def parse_releases(assets: list[dict[str, Any]]) -> list[Release]:
    """GA Temurin JDK releases of one feature line; version is the release name's `25.0.5+8`."""
    out: list[Release] = []
    for asset in assets:
        tag = str(asset.get("release_name") or "")
        version = tag.removeprefix("jdk-")
        stamp = str(asset.get("timestamp") or "")
        if tag.startswith("jdk-") and parse_version(version) and stamp:
            out.append(Release(version, tag, parse_date(stamp)))
    return out


def list_releases(
    _source: dict[str, Any],
    _policy: dict[str, Any],
    _now: dt.datetime,
    _ctx: RunContext,
) -> list[Release]:
    """GA releases of every Temurin LTS line: a pin moves to the next LTS, never to a non-LTS."""
    lts = runtime.http_json(f"{ADOPTIUM_API}/info/available_releases")[
        "available_lts_releases"
    ]
    query = urlencode(
        {
            "image_type": "jdk",
            "os": "linux",
            "architecture": "x64",
            "vendor": "eclipse",
            "page_size": 50,
            "sort_order": "DESC",
        }
    )
    out: list[Release] = []
    for feature in lts:
        url = f"{ADOPTIUM_API}/assets/feature_releases/{int(feature)}/ga?{query}"
        out += parse_releases(runtime.http_json(url))
    return out


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return (
        f"https://github.com/adoptium/temurin{rel.version.split('.')[0]}-binaries"
        f"/releases/tag/{quote(rel.tag)}"
    )


SOURCE = SourceType(
    name="adoptium",
    list=list_releases,
    url=release_url,
)
