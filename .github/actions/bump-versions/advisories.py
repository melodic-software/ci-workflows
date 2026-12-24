from __future__ import annotations

import json
import operator
import re
import urllib.parse
from collections.abc import Callable, Sequence
from typing import Any, NamedTuple

import runtime
import sources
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


class Package(NamedTuple):
    ecosystem: str
    name: str


def package_of(tool: dict[str, Any]) -> Package | None:
    named = tool.get("advisoryPackage")
    if named is None:
        ecosystem = sources.source_type(tool["source"]).ecosystem
        name = tool["source"].get("package")
        return Package(ecosystem, name) if ecosystem and name else None
    if not (isinstance(named, dict) and named.get("ecosystem") and named.get("name")):
        raise BumpError("advisoryPackage needs an ecosystem and a name")
    return Package(str(named["ecosystem"]), str(named["name"]))


def _normal(ecosystem: str, name: str) -> str:
    if ecosystem == "pip":
        return re.sub(r"[-_.]+", "-", name).lower()
    return name.lower() if ecosystem == "nuget" else name


def _key(version: tuple[int, ...]) -> tuple[int, ...]:
    end = len(version)
    while end > 1 and version[end - 1] == 0:
        end -= 1
    return version[:end]


def parse_range(text: str | None) -> Range | None:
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


def _entries(advisory: dict[str, Any], package: Package) -> list[dict[str, Any]]:
    wanted = _normal(package.ecosystem, package.name)
    return [
        vuln
        for vuln in advisory.get("vulnerabilities") or []
        if (listed := vuln.get("package") or {}).get("ecosystem") == package.ecosystem
        and _normal(package.ecosystem, str(listed.get("name") or "")) == wanted
    ]


def _holds(vuln: dict[str, Any], version: tuple[int, ...]) -> bool:
    constraints = parse_range(vuln.get("vulnerable_version_range"))
    return constraints is not None and all(
        op(_key(version), bound) for op, bound in constraints
    )


def _patched(vuln: dict[str, Any]) -> tuple[int, ...] | None:
    version = parse_version(
        str(vuln.get("first_patched_version") or "").strip().removeprefix("v")
    )
    return None if version is None else _key(version)


def affects(
    advisory: dict[str, Any], version: tuple[int, ...], package: Package
) -> bool:
    return any(_holds(vuln, version) for vuln in _entries(advisory, package))


def fixes(
    advisory: dict[str, Any],
    pin: tuple[int, ...],
    candidate: tuple[int, ...],
    package: Package,
) -> bool:
    if affects(advisory, candidate, package):
        return False
    return any(
        _holds(vuln, pin)
        and (patched := _patched(vuln)) is not None
        and patched <= _key(candidate)
        for vuln in _entries(advisory, package)
    )


def exposed(
    advisory: dict[str, Any], version: tuple[int, ...], package: Package
) -> bool:
    return any(
        _holds(vuln, version)
        and ((patched := _patched(vuln)) is None or patched > _key(version))
        for vuln in _entries(advisory, package)
    )


def fixing_release(
    newer: Sequence[Release],
    current: str,
    advisories: Sequence[dict[str, Any]],
    package: Package,
) -> tuple[Release | None, list[str]]:
    pin = parse_version(current)
    if pin is None:
        return None, []

    def version(release: Release) -> tuple[int, ...]:
        return parse_version(release.version) or ()

    live = [
        a
        for a in advisories
        if a.get("type") == "reviewed" and not a.get("withdrawn_at")
    ]
    if any(
        parse_range(vuln.get("vulnerable_version_range")) is None
        for a in live
        for vuln in _entries(a, package)
    ):
        return None, []
    fixable = [
        a for a in live if any(fixes(a, pin, version(r), package) for r in newer)
    ]
    if not fixable:
        return None, []
    for release in sorted(newer, key=version):
        candidate = version(release)
        if all(fixes(a, pin, candidate, package) for a in fixable) and not any(
            exposed(a, candidate, package) and not exposed(a, pin, package)
            for a in live
        ):
            return release, sorted(str(a.get("ghsa_id")) for a in fixable)
    return None, []


def _read(package: Package, ctx: RunContext) -> list[dict[str, Any]] | BumpError:
    query = urllib.parse.urlencode(
        {
            "type": "reviewed",
            "ecosystem": package.ecosystem,
            "affects": package.name,
            "per_page": 100,
        }
    )
    label = f"{package.ecosystem} {package.name} reviewed advisories"
    try:
        status, _, body = runtime.gh_response(f"advisories?{query}", ctx=ctx)
        found = json.loads(body) if status == 200 else None
    except (BumpError, ValueError) as exc:
        return BumpError(f"{label} unread: {exc}")
    if not isinstance(found, list):
        return BumpError(f"{label} unread (HTTP {status})")
    return found


def reviewed(package: Package, ctx: RunContext) -> list[dict[str, Any]]:
    cache: dict[Package, list[dict[str, Any]] | BumpError] = ctx.state(
        "advisories", dict
    )
    if package not in cache:
        cache[package] = _read(package, ctx)
    found = cache[package]
    if isinstance(found, BumpError):
        raise found
    return found
