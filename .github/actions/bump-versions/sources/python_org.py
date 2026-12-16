"""CPython (python.org + uv download metadata) source type."""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass
from typing import Any

import runtime
from runtime import BumpError, RunContext, parse_date

from sources.base import RegistryVerifier, Release, SourceType


@dataclass(frozen=True)
class _PythonOrgMeta:
    uv: str
    builds: int
    slug: str


def _meta(rel: Release) -> _PythonOrgMeta:
    if not isinstance(rel.meta, _PythonOrgMeta):
        raise BumpError(
            f"python-org release {rel.version} is missing its build metadata"
        )
    return rel.meta


def uv_cpython_builds(metadata: dict[str, Any]) -> dict[str, int]:
    """CPython version -> number of builds with a sha256 in uv's download metadata."""
    builds: dict[str, int] = {}
    for item in metadata.values():
        if item.get("name") != "cpython" or item.get("prerelease"):
            continue
        if re.fullmatch(r"[0-9a-f]{64}", item.get("sha256") or ""):
            version = f"{item['major']}.{item['minor']}.{item['patch']}"
            builds[version] = builds.get(version, 0) + 1
    return builds


def list_releases(
    _source: dict[str, Any], policy: dict[str, Any], now: dt.datetime, ctx: RunContext
) -> list[Release]:
    """python.org stable releases that the newest uv past the patch cooldown can install.

    Lanes take uv's newest release on every apply (mise upgrade, winget), so a uv release
    past the cooldown is on every lane that applied since; its download metadata is the
    list of CPython builds, with their sha256, that uv installs.
    """
    wait = int(policy["cooldownDays"]["patch"]) * 86400
    uv = next(
        (
            r
            for r in runtime.gh_json("repos/astral-sh/uv/releases?per_page=30", ctx=ctx)
            if not r["draft"]
            and not r["prerelease"]
            and (now - parse_date(r["published_at"])).total_seconds() >= wait
        ),
        None,
    )
    if uv is None:
        raise BumpError("no astral-sh/uv release is past the cooldown")
    tag = uv["tag_name"]
    tree = runtime.gh_json(f"repos/astral-sh/uv/git/trees/{tag}?recursive=1", ctx=ctx)
    paths = [
        t["path"]
        for t in tree["tree"]
        if re.fullmatch(r"crates/[^/]+/download-metadata\.json", t["path"])
    ]
    if len(paths) != 1:
        raise BumpError(
            f"uv {tag} has {len(paths)} download-metadata.json files, not one"
        )
    builds = uv_cpython_builds(
        runtime.http_json(
            f"https://raw.githubusercontent.com/astral-sh/uv/{tag}/{paths[0]}"
        )
    )
    out: list[Release] = []
    for rel in runtime.http_json(
        "https://www.python.org/api/v2/downloads/release/?is_published=true"
    ):
        version = rel["name"].removeprefix("Python ")
        if rel["pre_release"] or version not in builds:
            continue
        meta = _PythonOrgMeta(uv=tag, builds=builds[version], slug=rel["slug"])
        out.append(Release(version, version, parse_date(rel["release_date"]), meta))
    return out


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return f"https://www.python.org/downloads/release/{_meta(rel).slug}/"


def verify(_verifier: RegistryVerifier, _source: dict[str, Any], rel: Release) -> str:
    meta = _meta(rel)
    return (
        f"python.org stable release; uv {meta.uv}'s download metadata"
        f" carries a sha256 for {meta.builds} CPython {rel.version} builds"
    )


SOURCE = SourceType(
    name="python-org",
    list=list_releases,
    url=release_url,
    verify=verify,
)
