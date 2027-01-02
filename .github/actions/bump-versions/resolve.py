from __future__ import annotations

import datetime as dt
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import advisories
import pins
import policy as policy_mod
import runtime
import sources
import verify
from pins import Pin, PinEdit
from runtime import BumpError, RunContext, file_digest, parse_version
from sources.base import Release, SourceType
from verify import Verifier


@dataclass(frozen=True)
class ResolveContext:
    policy: dict[str, Any]
    now: dt.datetime
    ctx: RunContext = field(default_factory=RunContext)
    lookup_digest: Callable[[str, str], str | None] = verify.oci_digest


def source_type(source: dict[str, Any]) -> SourceType:
    return sources.source_type(source)


def list_releases(
    source: dict[str, Any],
    policy: dict[str, Any],
    now: dt.datetime,
    ctx: RunContext | None = None,
) -> list[Release]:
    run_ctx = ctx or RunContext()
    listed: dict[str, list[Release]] = run_ctx.state("releases", dict)
    key = json.dumps(source, sort_keys=True)
    if key not in listed:
        listed[key] = source_type(source).list(source, policy, now, run_ctx)
    return list(listed[key])


def date_tags(
    source: dict[str, Any],
    releases: list[Release],
    current: str,
    ctx: RunContext | None = None,
) -> list[Release]:
    kind = source_type(source)
    if kind.date is None:
        return releases
    run_ctx = ctx or RunContext()
    cur = parse_version(current) or ()
    return [
        kind.date(source, r, run_ctx) if (parse_version(r.version) or ()) > cur else r
        for r in releases
    ]


def with_image(
    source: dict[str, Any],
    releases: list[Release],
    current: str,
    *,
    lookup_digest: Callable[[str, str], str | None] | None = None,
) -> list[Release]:
    image = source.get("requireImage")
    if not image:
        return releases
    digest_of = lookup_digest or verify.oci_digest
    cur = parse_version(current) or ()
    return [
        r
        for r in releases
        if (parse_version(r.version) or ()) <= cur or digest_of(image, r.version)
    ]


def release_url(source: dict[str, Any], release: Release) -> str:
    return source_type(source).url(source, release)


def file_list_edits(
    tool: dict[str, Any],
    listing: dict[str, str],
    release: Release,
    verifier: Verifier,
    file: Path,
) -> list[tuple[Pin, str]]:
    entries = runtime.yq_json(listing["path"], file)
    tree = runtime.gh_json(
        f"repos/{tool['source']['repo']}/git/trees/{release.tag}?recursive=1",
        ctx=verifier.ctx,
    )
    match = re.compile(listing["treeMatch"])
    upstream = {
        t["path"]
        for t in tree["tree"]
        if t["type"] == "blob" and match.search(t["path"])
    }
    listed = {e["path"] for e in entries if match.search(e["path"])}
    if upstream != listed:
        added, gone = sorted(upstream - listed), sorted(listed - upstream)
        raise BumpError(
            f"{release.tag} changes the file list (added {added}, removed {gone}); edit it by hand"
        )
    targets: list[tuple[Pin, str]] = []
    for i, entry in enumerate(entries):
        url = policy_mod.fill(listing["url"], release.version, entry["path"])
        targets.append((pins.pin_for(f"{listing['path']}[{i}].url", tool["file"]), url))
        sha = file_digest(runtime.fetch(url, verifier.work / "file"), "sha256")
        targets.append(
            (pins.pin_for(f"{listing['path']}[{i}].sha256", tool["file"]), sha)
        )
    return targets


def _plan_with_verifier(
    tool: dict[str, Any],
    release: Release,
    work: Path,
    policy: dict[str, Any],
    ctx: RunContext | None = None,
) -> tuple[list[PinEdit], str, bool]:
    file = Path(tool["file"])
    version = release.version
    if parse_version(version) is None:
        raise BumpError(
            f"release {version!r} is not a plain version; nothing is written"
        )
    verifier = Verifier(tool, release, work, policy, ctx=ctx)
    verifier.registry()
    targets: list[tuple[Pin, str]] = [
        (
            pins.pin_for(
                tool["version"], tool["file"], by_path=bool(tool.get("eachRecord"))
            ),
            policy_mod.fill(tool.get("format", "{version}"), version),
        )
    ]
    for item in tool.get("fields", []):
        new = (
            policy_mod.fill(item["template"], version)
            if "template" in item
            else verifier.digest(item["digest"], version)
        )
        targets.append(
            (pins.pin_for(item["path"], item.get("file", tool["file"])), new)
        )
    listing = tool.get("fileList")
    if listing:
        targets += file_list_edits(tool, listing, release, verifier, file)
    verifier.publisher()
    edits = [pin.plan(new) for pin, new in targets]
    if tool.get("reportUnpinned"):
        pinned = {
            policy_mod.fill(f["digest"]["asset"], version)
            for f in tool["fields"]
            if "asset" in f.get("digest", {})
        }
        extra = sorted(set(verifier.checksums()) - pinned)
        verifier.notes.append(
            f"release assets not pinned: {', '.join(extra) or 'none'}"
        )
    return edits, verifier.verification(), verifier.is_cryptographically_verified()


def planned_edits(
    tool: dict[str, Any],
    release: Release,
    work: Path,
    policy: dict[str, Any],
    ctx: RunContext | None = None,
) -> tuple[list[PinEdit], str]:
    edits, note, _ = _plan_with_verifier(tool, release, work, policy, ctx=ctx)
    return edits, note


def _select_release(
    tool: dict[str, Any], current: str, run: ResolveContext
) -> policy_mod.Selection:
    source = tool["source"]
    listed = list_releases(source, run.policy, run.now, ctx=run.ctx)
    releases = with_image(
        source,
        date_tags(source, listed, current, ctx=run.ctx),
        current,
        lookup_digest=run.lookup_digest,
    )
    sel = policy_mod.select(releases, current, run.policy, tool, run.now)
    package = advisories.package_of(tool)
    if package and sel.latest and sel.chosen != sel.latest:
        found = advisories.reviewed(package, run.ctx)
        return policy_mod.security_fix(sel, current, found, package)
    return sel


def _selection_facts(
    sel: policy_mod.Selection, current: str, now: dt.datetime
) -> dict[str, Any]:
    facts: dict[str, Any] = {}
    if sel.beyond_line:
        facts["latestOutsideLine"] = sel.beyond_line.version
    if sel.beyond_line_ready:
        facts["outsideLinePastCooldown"] = sel.beyond_line_ready.version
    return facts | {
        "latest": sel.latest.version if sel.latest else current,
        "latestDate": policy_mod.iso(sel.latest.date) if sel.latest else None,
        "daysBehind": policy_mod.days_between(
            sel.oldest_newer.date if sel.oldest_newer else None, now
        ),
        "cooldownDays": sel.cooldown,
        "cooldownApplied": bool(sel.latest and sel.chosen != sel.latest),
        "exception": None,
        "target": sel.chosen.version if sel.chosen else None,
    }


def resolve_tool(
    row: dict[str, Any], tool: dict[str, Any], work: Path, run: ResolveContext
) -> list[PinEdit] | None:
    run_ctx = run.ctx
    scalar = pins.read_pin(tool["version"], Path(tool["file"]))
    row["current"] = policy_mod.pinned_version(tool, str(scalar))
    sel = _select_release(tool, row["current"], run)
    row |= _selection_facts(sel, row["current"], run.now)
    if sel.chosen is None:
        row["outcome"] = "current" if sel.latest is None else "held-by-cooldown"
        return None
    row["sourceType"] = tool["source"]["type"]
    row["targetCooldown"] = (
        0
        if sel.bypass
        else policy_mod.cooldown_days(
            run.policy, tool, row["current"], sel.chosen.version
        )
    )
    if sel.bypass:
        row["securityBypass"] = list(sel.bypass)
    if "trustTier" in tool:
        row["trustTier"] = tool["trustTier"]
    work.mkdir(parents=True, exist_ok=True)
    edits, verification, crypto_verified = _plan_with_verifier(
        tool, sel.chosen, work, run.policy, ctx=run_ctx
    )
    row["verification"] = verification
    if "unverified" in tool.get("verify", {}):
        row["unverified"] = tool["verify"]["unverified"]
    row["cryptoVerified"] = crypto_verified
    row["edits"] = [e.to_result() for e in edits]
    row["releaseUrl"] = release_url(tool["source"], sel.chosen)
    changes = source_type(tool["source"]).changes
    if changes is not None:
        found = changes(tool["source"], row["current"], sel.chosen, run_ctx)
        if found:
            row["manifestChanges"] = found
    row["outcome"] = "resolved"
    return edits
