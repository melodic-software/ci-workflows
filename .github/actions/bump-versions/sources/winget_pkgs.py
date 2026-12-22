"""Windows Package Manager (winget-pkgs) source type with per-run state."""

from __future__ import annotations

import datetime as dt
import hashlib
import itertools
import json
import re
import sqlite3
import sys
import tempfile
import time
import zipfile
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote, urlparse

import runtime
from runtime import (
    GITHUB_COMMITTER,
    UNDATED,
    BumpError,
    RateLimitedError,
    RunContext,
    failure_text,
    parse_date,
    parse_version,
)

from sources.base import RegistryVerifier, Release, SourceType

WINGET_REPO = "microsoft/winget-pkgs"
WINGET_CDN = "https://cdn.winget.microsoft.com/cache"
WINGET_INDEX = f"{WINGET_CDN}/source.msix"
WINGET_INDEX_MAX_AGE = dt.timedelta(days=7)
WINGET_SPACING = 1.0
RATE_LIMIT_RETRIES = 2
RATE_LIMIT_BUDGET = 300.0
WINGET_FACTS = ("InstallerType", "InstallerSwitches", "Scope", "Installer URL host")

WingetEntry = tuple[str, str]
"""A version's merged manifest in the source index: its path under WINGET_CDN and SHA256."""


@dataclass(frozen=True)
class _WingetMeta:
    path: str


def _meta(rel: Release) -> _WingetMeta:
    if not isinstance(rel.meta, _WingetMeta):
        raise BumpError(
            f"winget-pkgs release {rel.version} is missing its manifest path"
        )
    return rel.meta


@dataclass
class Throttle:
    """One run's pacing of winget-pkgs REST reads and its budget for waiting out rate limits."""

    last: float = float("-inf")
    waited: float = 0.0
    deferred: str = ""


@dataclass
class WingetState:
    """All mutable winget state for one prepare run."""

    throttle: Throttle = field(default_factory=Throttle)
    dates: dict[str, dt.datetime] = field(default_factory=dict)
    index: tuple[dict[str, dict[str, WingetEntry]], dt.datetime] | BumpError | None = (
        None
    )
    manifests: dict[tuple[str, str], dict[str, Any]] = field(default_factory=dict)


def _state(ctx: RunContext) -> WingetState:
    return ctx.state("winget-pkgs", WingetState)


def package_dir(package: str) -> str:
    """A package's folder in winget-pkgs: each dot of the id is a folder, under its first letter."""
    return f"manifests/{package[0].lower()}/{package.replace('.', '/')}"


def rate_limit_wait(
    status: int, headers: dict[str, str], body: str, attempt: int
) -> float | None:
    """Seconds GitHub asks a client to wait before retrying, or None for no rate limit.

    In the order GitHub's REST best practices give: retry-after, then x-ratelimit-reset once
    x-ratelimit-remaining is 0, else at least a minute, doubling on each further attempt.
    """
    remaining = headers.get("x-ratelimit-remaining")
    if status != 429 and not (
        status == 403
        and (
            "retry-after" in headers or remaining == "0" or "rate limit" in body.lower()
        )
    ):
        return None
    if "retry-after" in headers:
        return float(headers["retry-after"])
    if remaining == "0" and "x-ratelimit-reset" in headers:
        return max(0.0, float(headers["x-ratelimit-reset"]) - time.time())
    return 60.0 * 2**attempt


def winget_rest(path: str, ctx: RunContext) -> Any:
    """A winget-pkgs REST read, serial and WINGET_SPACING apart, retried after a rate limit.

    The commits endpoint on that repository is git-backed and costly. A rate
    limit that outlasts RATE_LIMIT_RETRIES or the run's RATE_LIMIT_BUDGET raises RateLimitedError,
    and every later read in the run raises it too without sending a request.
    """
    throttle = _state(ctx).throttle
    attempt = 0
    while True:
        if throttle.deferred:
            raise RateLimitedError(throttle.deferred)
        time.sleep(max(0.0, throttle.last + WINGET_SPACING - time.monotonic()))
        status, headers, body = runtime.gh_response(path, ctx=ctx)
        throttle.last = time.monotonic()
        wait = rate_limit_wait(status, headers, body, attempt)
        if wait is None:
            if status >= 400:
                raise BumpError(
                    f"gh api {path} failed (HTTP {status}): {body.strip()[-400:]}"
                )
            return json.loads(body)
        event = {
            "event": "rate-limited",
            "path": path,
            "status": status,
            "waitSeconds": wait,
        }
        if attempt >= RATE_LIMIT_RETRIES or throttle.waited + wait > RATE_LIMIT_BUDGET:
            throttle.deferred = (
                f"GitHub rate-limited winget-pkgs reads (HTTP {status}) past the run's"
                f" {RATE_LIMIT_BUDGET:.0f}s wait budget; deferred to the next run"
            )
            print(json.dumps({**event, "deferred": True}), file=sys.stderr, flush=True)
            raise RateLimitedError(throttle.deferred)
        print(json.dumps(event), file=sys.stderr, flush=True)
        throttle.waited += wait
        time.sleep(wait)
        attempt += 1


def load_index(
    ctx: RunContext,
) -> tuple[dict[str, dict[str, WingetEntry]], dt.datetime] | BumpError:
    """Every package id's versions in the community source index, read once per run.

    A failed read is stored rather than raised, so every winget record in the run fails on
    it without downloading the index again.
    """
    state = _state(ctx)
    if state.index is not None:
        return state.index
    versions: dict[str, dict[str, WingetEntry]] = {}
    try:
        with tempfile.TemporaryDirectory() as tmp:
            msix = runtime.fetch(WINGET_INDEX, Path(tmp) / "source.msix")
            db = Path(tmp) / "index.db"
            with zipfile.ZipFile(msix) as archive:
                db.write_bytes(archive.read("Public/index.db"))
            con = sqlite3.connect(db)
            try:
                rows = con.execute(
                    "WITH RECURSIVE p(m, parent, path) AS ("
                    " SELECT m.rowid, pp.parent, pp.pathpart FROM manifest m"
                    " JOIN pathparts pp ON m.pathpart = pp.rowid"
                    " UNION ALL SELECT p.m, pp.parent, pp.pathpart || '/' || p.path"
                    " FROM p JOIN pathparts pp ON p.parent = pp.rowid)"
                    " SELECT i.id, v.version, p.path, m.hash FROM p"
                    " JOIN manifest m ON p.m = m.rowid JOIN ids i ON m.id = i.rowid"
                    " JOIN versions v ON m.version = v.rowid"
                    " WHERE p.parent IS NULL ORDER BY m.rowid"
                ).fetchall()
                written = con.execute(
                    "SELECT value FROM metadata WHERE name = 'lastwritetime'"
                ).fetchone()
            finally:
                con.close()
    except (BumpError, KeyError, OSError, zipfile.BadZipFile, sqlite3.Error) as exc:
        state.index = BumpError(
            f"winget source index {WINGET_INDEX} unreadable: {failure_text(exc)}"
        )
        return state.index
    if written is None:
        state.index = BumpError(
            f"winget source index {WINGET_INDEX} has no lastwritetime"
        )
        return state.index
    for package, version, path, sha in rows:
        versions.setdefault(package, {})[version] = (path, bytes(sha or b"").hex())
    state.index = (versions, dt.datetime.fromtimestamp(int(written[0]), dt.UTC))
    return state.index


def winget_versions(
    ctx: RunContext,
) -> tuple[dict[str, dict[str, WingetEntry]], dt.datetime]:
    index = load_index(ctx)
    if isinstance(index, BumpError):
        raise index
    return index


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], now: dt.datetime, ctx: RunContext
) -> list[Release]:
    """The package's versions in the source index, undated until date_tags reads their first
    winget-pkgs commit; no GitHub request."""
    package = source["package"]
    versions, written = winget_versions(ctx)
    if now - written > WINGET_INDEX_MAX_AGE:
        raise BumpError(
            f"winget source index last written {written.isoformat()},"
            f" more than {WINGET_INDEX_MAX_AGE.days} days before this run"
        )
    if package not in versions:
        raise BumpError(f"{package} is not in the winget source index")
    out: list[Release] = []
    for version in versions[package]:
        if parse_version(version) is None:
            print(
                json.dumps(
                    {
                        "event": "version-dropped",
                        "package": package,
                        "version": version,
                        "reason": "not dotted-numeric",
                    }
                ),
                file=sys.stderr,
                flush=True,
            )
            continue
        meta = _WingetMeta(path=f"{package_dir(package)}/{version}")
        out.append(Release(version, version, UNDATED, meta))
    return out


def date_release(_source: dict[str, Any], rel: Release, ctx: RunContext) -> Release:
    """Date a version by the first commit to its folder, read once per folder in a run.

    winget-pkgs lands each pull request as a squash commit GitHub makes and signs, so the
    date is GitHub's, not an author's, and auto-merge does not wait the cooldown again from
    the bot's commit. A version whose first commit GitHub did not make and sign stays undated,
    so it never ages past its cooldown and later versions still move.
    """
    state = _state(ctx)
    path = _meta(rel).path
    if path not in state.dates:
        oldest: dict[str, Any] | None = None
        for page in itertools.count(1):
            query = f"path={quote(path)}&sha=master&per_page=100&page={page}"
            commits = winget_rest(f"repos/{WINGET_REPO}/commits?{query}", ctx)
            oldest = commits[-1] if commits else oldest
            if len(commits) < 100:
                break
        if oldest is None:
            raise BumpError(f"no winget-pkgs commit touches {path}")
        commit = oldest["commit"]
        signed = commit["committer"].get("email") == GITHUB_COMMITTER and (
            commit.get("verification") or {}
        ).get("verified")
        if not signed:
            event = {"event": "undated", "path": path, "commit": oldest.get("sha", "?")}
            print(json.dumps(event), file=sys.stderr, flush=True)
        state.dates[path] = (
            parse_date(commit["committer"]["date"]) if signed else UNDATED
        )
    return Release(rel.version, rel.tag, state.dates[path], rel.meta)


def load_manifest(package: str, version: str, ctx: RunContext) -> dict[str, Any]:
    """A version's merged manifest from the winget CDN, its bytes checked against the SHA256
    the source index records; no GitHub request. A 429 that outlasts curl's own retries
    defers the tool and every later winget read in the run."""
    state = _state(ctx)
    if state.throttle.deferred:
        raise RateLimitedError(state.throttle.deferred)
    key = (package, version)
    if key in state.manifests:
        return state.manifests[key]
    entry = winget_versions(ctx)[0].get(package, {}).get(version)
    if entry is None:
        raise BumpError(f"{package} {version} is not in the winget source index")
    path, sha = entry
    url = f"{WINGET_CDN}/{quote(path)}"
    try:
        with tempfile.TemporaryDirectory() as tmp:
            data = runtime.fetch(url, Path(tmp) / "manifest.yaml").read_bytes()
    except BumpError as exc:
        if "error: 429" not in str(exc):
            raise
        state.throttle.deferred = (
            "The winget CDN rate-limited manifest reads (HTTP 429) past curl's retries;"
            " deferred to the next run"
        )
        print(
            json.dumps({"event": "rate-limited", "url": url, "deferred": True}),
            file=sys.stderr,
            flush=True,
        )
        raise RateLimitedError(state.throttle.deferred) from exc
    got = hashlib.sha256(data).hexdigest()
    if got != sha:
        raise BumpError(
            f"{url} has SHA256 {got}, the source index records {sha or 'none'}"
        )
    doc: Any = json.loads(
        runtime.run(["yq", "-o=json", ".", "-"], input_text=data.decode("utf-8"))
    )
    if not isinstance(doc, dict) or doc.get("ManifestType") not in (
        "merged",
        "singleton",
    ):
        raise BumpError(f"{url} is not a merged or singleton manifest")
    manifest = cast("dict[str, Any]", doc)
    state.manifests[key] = manifest
    return manifest


def winget_installers(
    package: str, version: str, ctx: RunContext
) -> tuple[dict[str, Any], str]:
    """A version's installer manifest and its Publisher, both in its one merged manifest."""
    manifest = load_manifest(package, version, ctx)
    return manifest, str(manifest.get("Publisher"))


def release_url(_source: dict[str, Any], rel: Release) -> str:
    return f"https://github.com/{WINGET_REPO}/tree/master/{_meta(rel).path}"


def verify(verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    package = source["package"]
    manifest, _ = winget_installers(package, rel.version, verifier.ctx)
    installers: list[dict[str, Any]] = manifest.get("Installers") or []
    unhashed = [
        i.get("InstallerUrl")
        for i in installers
        if not re.fullmatch(r"[0-9A-Fa-f]{64}", str(i.get("InstallerSha256") or ""))
    ]
    if not installers or unhashed:
        raise BumpError(
            f"{package} {rel.version} lists installers without an InstallerSha256: {unhashed}"
        )
    return (
        f"winget-pkgs: {len(installers)} installers in {package} {rel.version}, each with an"
        " InstallerSha256 winget checks before it installs"
    )


def winget_facts(
    package: str, version: str, ctx: RunContext
) -> tuple[dict[str, dict[str, str]], str]:
    """Each installer's facts by its identity, and the package's Publisher.

    An installer is known by its Architecture and InstallerLocale. Installers sharing those
    are told apart by Scope and InstallerType (read through the manifest-level default),
    so list order does not matter; position only breaks a tie left after that.
    """
    manifest, publisher = winget_installers(package, version, ctx)
    installers: list[dict[str, Any]] = manifest.get("Installers") or []

    def text(value: Any) -> str:
        if value is None:
            return "none"
        return value if isinstance(value, str) else json.dumps(value, sort_keys=True)

    def ident(i: dict[str, Any], keys: tuple[str, ...]) -> str:
        return "/".join(str(v) for k in keys if (v := i.get(k, manifest.get(k))))

    base = ("Architecture", "InstallerLocale")
    shared = Counter(ident(i, base) for i in installers)
    facts: dict[str, dict[str, str]] = {}
    for n, i in enumerate(installers, 1):
        own = ident(i, base)
        if shared[own] > 1:
            own = ident(i, (*base, "Scope", "InstallerType"))
        label, seen = own or f"#{n}", 1
        while label in facts:
            seen += 1
            label = f"{own or n}#{seen}"
        facts[label] = {
            **{k: text(i.get(k, manifest.get(k))) for k in WINGET_FACTS[:3]},
            "Installer URL host": text(urlparse(str(i.get("InstallerUrl"))).hostname),
        }
    return facts, publisher


def winget_changes(
    source: dict[str, Any], current: str, rel: Release, ctx: RunContext
) -> list[dict[str, str]]:
    """Each installer fact that differs between the pinned and the chosen version.

    Any difference sends the bump to review instead of auto-merge: a new installer type,
    switch or scope can set the package up differently, and a new download host or publisher
    can mean a hijacked package.

    Facts are compared installer by installer for the installers both versions list; an
    installer added or dropped shows in Installers and Installer count. A pinned version
    the source index no longer holds cannot be compared, so it counts as changed.
    """
    package = source["package"]
    new, new_publisher = winget_facts(package, rel.version, ctx)
    try:
        old, old_publisher = winget_facts(package, current, ctx)
    except BumpError as exc:
        return [
            {
                "field": "Manifest",
                "old": f"{current} unreadable: {exc}",
                "new": rel.version,
            }
        ]
    common = sorted(set(old) & set(new))

    def shown(facts: dict[str, dict[str, str]], field: str) -> str:
        values = [facts[k][field] for k in common]
        if len(set(values)) == 1:
            return values[0]
        return ", ".join(f"{k}: {facts[k][field]}" for k in common) or "none"

    rows = [(f, shown(old, f), shown(new, f)) for f in WINGET_FACTS]
    rows += [
        ("Publisher", old_publisher, new_publisher),
        ("Installers", ", ".join(sorted(old)), ", ".join(sorted(new))),
        ("Installer count", str(len(old)), str(len(new))),
    ]
    return [{"field": f, "old": o, "new": n} for f, o, n in rows if o != n]


SOURCE = SourceType(
    name="winget-pkgs",
    list=list_releases,
    url=release_url,
    date=date_release,
    verify=verify,
    changes=winget_changes,
)
