"""Shared source-type contract and Release model."""

from __future__ import annotations

import datetime as dt
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Protocol

import runtime
from runtime import RunContext, parse_date


class RegistryVerifier(Protocol):
    """Minimal verifier interface passed to a source type's registry check."""

    policy: dict[str, Any]
    work: Path
    ctx: RunContext

    def download(self, url: str) -> Path: ...


@dataclass(frozen=True)
class Release:
    """One upstream release; meta is private to the source module that created it."""

    version: str
    tag: str
    date: dt.datetime
    meta: Any = field(default=None, compare=False)


def date_by_tag_commit(repo: str, rel: Release, ctx: RunContext) -> Release:
    """Date rel by the committer date of its tag's commit in the GitHub repository."""
    commit = runtime.gh_json(f"repos/{repo}/commits/{rel.tag}", ctx=ctx)["commit"]
    return replace(rel, date=parse_date(commit["committer"]["date"]))


Lister = Callable[
    [dict[str, Any], dict[str, Any], dt.datetime, RunContext], list[Release]
]
Dater = Callable[[dict[str, Any], Release, RunContext], Release]
Linker = Callable[[dict[str, Any], Release], str]
RegistryCheck = Callable[[RegistryVerifier, dict[str, Any], Release], str]
ManifestDiff = Callable[
    [dict[str, Any], str, Release, RunContext], list[dict[str, str]]
]


@dataclass(frozen=True)
class SourceType:
    """One source type's release listing, per-release dating, release page and registry check.

    date re-dates each release above the pin whose listing carries no usable date;
    author_dated marks a date set by whoever made the commit, so auto-merge also waits the
    cooldown from the bot's own commit (tag_cooldown); changes lists what the chosen release's
    install changes against the pin, which sends the bump to review; ecosystem is the GitHub
    Advisory Database ecosystem that names packages as this source's `package` does.
    """

    name: str
    list: Lister
    url: Linker
    date: Dater | None = None
    verify: RegistryCheck | None = None
    author_dated: bool = False
    changes: ManifestDiff | None = None
    ecosystem: str | None = None
    checks_signature: bool = False
