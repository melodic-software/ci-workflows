from __future__ import annotations

import datetime as dt
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Protocol

import runtime
from runtime import RunContext, parse_date


class RegistryVerifier(Protocol):
    policy: dict[str, Any]
    work: Path
    ctx: RunContext
    tool: dict[str, Any]

    def download(self, url: str) -> Path: ...


@dataclass(frozen=True)
class Release:
    version: str
    tag: str
    date: dt.datetime
    meta: Any = field(default=None, compare=False)


def date_by_tag_commit(repo: str, rel: Release, ctx: RunContext) -> Release:
    commit = runtime.gh_json(f"repos/{repo}/commits/{rel.tag}", ctx=ctx)["commit"]
    return replace(rel, date=parse_date(commit["committer"]["date"]))


Lister = Callable[
    [dict[str, Any], dict[str, Any], dt.datetime, RunContext], list[Release]
]
Dater = Callable[[dict[str, Any], Release, RunContext], Release]
Linker = Callable[[dict[str, Any], Release], str]
RegistryCheck = Callable[[RegistryVerifier, dict[str, Any], Release], str]
HashList = Callable[[Release], list[str]]
ManifestDiff = Callable[
    [dict[str, Any], str, Release, RunContext], list[dict[str, str]]
]


@dataclass(frozen=True)
class SourceType:
    name: str
    list: Lister
    url: Linker
    date: Dater | None = None
    verify: RegistryCheck | None = None
    author_dated: bool = False
    changes: ManifestDiff | None = None
    ecosystem: str | None = None
    checks_signature: bool = False
    hashes: HashList | None = None
