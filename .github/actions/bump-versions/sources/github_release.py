"""GitHub Releases source type."""

from __future__ import annotations

import datetime as dt
from typing import Any

import runtime
from runtime import RunContext, parse_date, parse_version

from sources.base import Release, SourceType


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, ctx: RunContext
) -> list[Release]:
    prefix = source.get("tagPrefix", "")
    per_page = source.get("perPage", 100)
    out: list[Release] = []
    for rel in runtime.gh_json(
        f"repos/{source['repo']}/releases?per_page={per_page}", ctx=ctx
    ):
        tag = rel["tag_name"]
        if rel["draft"] or rel["prerelease"] or not tag.startswith(prefix):
            continue
        version = tag[len(prefix) :]
        if parse_version(version) is not None and rel.get("published_at"):
            out.append(Release(version, tag, parse_date(rel["published_at"])))
    return out


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://github.com/{source['repo']}/releases/tag/{rel.tag}"


SOURCE = SourceType(
    name="github-release",
    list=list_releases,
    url=release_url,
)
