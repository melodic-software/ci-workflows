"""Upstream repository security advisories, so the release that fixes the pin skips the cooldown.

A tool's advisories come from the repository security advisories of the GitHub repository its
`advisories` key names, else its source's `repo`. An advisory affects a version that one of its
vulnerable_version_range strings (`< 1.2.3`, `>= 1.0.0, <= v1.2.2`) holds; a range that does not
parse is skipped, so an advisory counts only where its ranges say which versions it covers.
"""

from __future__ import annotations

import json
import operator
import re
from collections.abc import Callable, Sequence
from typing import Any

import runtime
from runtime import BumpError, RunContext, parse_version
from sources.base import Release

OPS: dict[str, Callable[[Any, Any], bool]] = {
    "<": operator.lt,
    "<=": operator.le,
    ">": operator.gt,
    ">=": operator.ge,
    "=": operator.eq,
    "!=": operator.ne,
}
CONSTRAINT = re.compile(r"\s*(<=|>=|!=|<|>|=)?\s*v?(\S+)\s*")

Range = list[tuple[Callable[[Any, Any], bool], tuple[int, ...]]]


def _key(version: tuple[int, ...]) -> tuple[int, ...]:
    """A version without trailing zero parts, so 7.7.1.0 equals 7.7.1."""
    end = len(version)
    while end > 1 and version[end - 1] == 0:
        end -= 1
    return version[:end]


def parse_range(text: str | None) -> Range | None:
    """`op version` constraints joined by commas, or None when any part does not parse."""
    if not text:
        return None
    constraints: Range = []
    for part in text.split(","):
        match = CONSTRAINT.fullmatch(part)
        version = parse_version(match.group(2)) if match else None
        if match is None or version is None:
            return None
        constraints.append((OPS[match.group(1) or "="], _key(version)))
    return constraints


def affects(advisory: dict[str, Any], version: tuple[int, ...]) -> bool:
    for vuln in advisory.get("vulnerabilities") or []:
        constraints = parse_range(vuln.get("vulnerable_version_range"))
        if constraints and all(op(_key(version), bound) for op, bound in constraints):
            return True
    return False


def fixing_release(
    newer: Sequence[Release], current: str, advisories: Sequence[dict[str, Any]]
) -> tuple[Release | None, list[str]]:
    """The oldest of `newer` that every advisory affecting the pin and fixed by some release of
    `newer` leaves behind, and those advisories' GHSA ids; (None, []) when none qualifies.

    The oldest, as Dependabot security updates move to the minimum version with the patch, so
    only that release skips the soak and any newer one still waits its cooldown.
    """
    pin = parse_version(current)
    if pin is None:
        return None, []

    def version(release: Release) -> tuple[int, ...]:
        return parse_version(release.version) or ()

    fixable = [
        a
        for a in advisories
        if not a.get("withdrawn_at")
        and affects(a, pin)
        and any(not affects(a, version(r)) for r in newer)
    ]
    if not fixable:
        return None, []
    for release in sorted(newer, key=version):
        if not any(affects(a, version(release)) for a in fixable):
            return release, sorted(str(a.get("ghsa_id")) for a in fixable)
    return None, []


def _read(repo: str, ctx: RunContext) -> list[dict[str, Any]] | BumpError:
    path = (
        f"repos/{repo}/security-advisories"
        "?state=published&sort=published&direction=desc&per_page=100"
    )
    try:
        status, _, body = runtime.gh_response(path, ctx=ctx)
        found = json.loads(body) if status == 200 else None
    except (BumpError, ValueError) as exc:
        return BumpError(f"{repo} security advisories unread: {exc}")
    if not isinstance(found, list):
        return BumpError(f"{repo} security advisories unread (HTTP {status})")
    return found


def published(repo: str, ctx: RunContext) -> list[dict[str, Any]]:
    """The repository's newest 100 published security advisories, read once per run; a failed
    read is kept too, so it costs one request however many tools name the repository."""
    cache: dict[str, list[dict[str, Any]] | BumpError] = ctx.state("advisories", dict)
    if repo not in cache:
        cache[repo] = _read(repo, ctx)
    found = cache[repo]
    if isinstance(found, BumpError):
        raise found
    return found
