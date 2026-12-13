"""Go module proxy (goproxy) source type."""

from __future__ import annotations

import datetime as dt
import re
from typing import Any

import runtime
from runtime import UNDATED, BumpError, RunContext, parse_date, parse_version

from sources.base import RegistryVerifier, Release, SourceType

GOPROXY = "https://proxy.golang.org"
GOSUMDB = "https://sum.golang.org"


def module_path(module: str) -> str:
    """The module proxy's case encoding: each upper-case letter becomes ! and its lower case."""
    return re.sub(r"[A-Z]", lambda m: "!" + m.group(0).lower(), module)


def parse_versions(listing: str) -> list[Release]:
    """`@v/list` tags as releases, undated until date_tags reads their `.info`; prereleases
    and +incompatible versions dropped."""
    out: list[Release] = []
    for tag in listing.split():
        version = tag.removeprefix("v")
        if tag.startswith("v") and parse_version(version) is not None:
            out.append(Release(version, tag, UNDATED))
    return out


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, _ctx: RunContext
) -> list[Release]:
    return parse_versions(
        runtime.http_text(f"{GOPROXY}/{module_path(source['package'])}/@v/list")
    )


def date_release(source: dict[str, Any], rel: Release, _ctx: RunContext) -> Release:
    info = runtime.http_json(
        f"{GOPROXY}/{module_path(source['package'])}/@v/{rel.tag}.info"
    )
    return Release(rel.version, rel.tag, parse_date(info["Time"]), rel.meta)


def release_url(source: dict[str, Any], rel: Release) -> str:
    return f"https://pkg.go.dev/{source['package']}@{rel.tag}"


def verify(_verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    module = source["package"]
    record = runtime.http_text(f"{GOSUMDB}/lookup/{module_path(module)}@{rel.tag}")
    hashes = [
        line
        for line in record.splitlines()
        if re.fullmatch(
            rf"{re.escape(module)} {re.escape(rel.tag)}(/go\.mod)? h1:\S+", line
        )
    ]
    if len(hashes) != 2:
        raise BumpError(
            f"sum.golang.org has no module and go.mod hash for {module}@{rel.tag}"
        )
    return (
        f"sum.golang.org records {module}@{rel.tag}; go install checks the module "
        "against it at install"
    )


SOURCE = SourceType(
    name="goproxy",
    list=list_releases,
    url=release_url,
    date=date_release,
    verify=verify,
    author_dated=True,
    ecosystem="go",
)
