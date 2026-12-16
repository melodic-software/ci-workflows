"""GitHub Tags source type."""

from __future__ import annotations

import datetime as dt
from typing import Any

import runtime
from runtime import UNDATED, RunContext, parse_date, parse_version

from sources.base import Release, SourceType


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, ctx: RunContext
) -> list[Release]:
    prefix = source.get("tagPrefix", "")
    out: list[Release] = []
    for tag in runtime.gh_json(f"repos/{source['repo']}/tags?per_page=100", ctx=ctx):
        name = tag["name"]
        version = name[len(prefix) :] if name.startswith(prefix) else ""
        if parse_version(version) is not None:
            out.append(Release(version, name, UNDATED))
    return out


def date_release(source: dict[str, Any], rel: Release, ctx: RunContext) -> Release:
    commit = runtime.gh_json(f"repos/{source['repo']}/commits/{rel.tag}", ctx=ctx)[
        "commit"
    ]
    return Release(
        rel.version, rel.tag, parse_date(commit["committer"]["date"]), rel.meta
    )


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://github.com/{source['repo']}/tree/{rel.tag}"


SOURCE = SourceType(
    name="github-tag",
    list=list_releases,
    url=release_url,
    date=date_release,
    author_dated=True,
)
