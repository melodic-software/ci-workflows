"""Go toolchain (go.dev/dl) source type."""

from __future__ import annotations

import datetime as dt
from typing import Any

import runtime
from runtime import UNDATED, RunContext, parse_version

from sources.base import Release, SourceType, date_by_tag_commit

GO_RELEASES = "https://go.dev/dl/?mode=json&include=all"


def parse_releases(doc: list[dict[str, Any]]) -> list[Release]:
    """Stable Go toolchains from go.dev/dl's JSON, undated: the listing carries no dates."""
    out: list[Release] = []
    for entry in doc:
        tag = str(entry.get("version") or "")
        version = tag.removeprefix("go")
        if entry.get("stable") and tag.startswith("go") and parse_version(version):
            out.append(Release(version, tag, UNDATED))
    return out


def list_releases(
    _source: dict[str, Any],
    _policy: dict[str, Any],
    _now: dt.datetime,
    _ctx: RunContext,
) -> list[Release]:
    return parse_releases(runtime.http_json(GO_RELEASES))


def date_release(_source: dict[str, Any], rel: Release, ctx: RunContext) -> Release:
    return date_by_tag_commit("golang/go", rel, ctx)


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return f"https://go.dev/doc/devel/release#{rel.tag}"


SOURCE = SourceType(
    name="go-dev",
    list=list_releases,
    url=release_url,
    date=date_release,
    author_dated=True,
)
