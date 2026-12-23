"""Bump unit preparation, afterBump hook execution and working-tree capture."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import zipfile
from collections import Counter
from collections.abc import Callable, Collection
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import github_pr
import pins
import policy as policy_mod
import resolve as resolve_mod
import runtime
import verify
from pins import PinEdit
from runtime import BumpError, RateLimitedError, RunContext, failure_text, parse_date

TOOL_ERRORS: tuple[type[Exception], ...] = (
    BumpError,
    OSError,
    RuntimeError,
    ValueError,
    LookupError,
    TypeError,
    AttributeError,
    ArithmeticError,
    subprocess.SubprocessError,
    sqlite3.Error,
    zipfile.BadZipFile,
    re.error,
)

Ready = tuple[dict[str, Any], dict[str, Any], list[PinEdit]]


def release(item: Ready) -> tuple[str, str]:
    row, tool, _ = item
    return json.dumps(tool.get("source"), sort_keys=True), row["target"]


@dataclass(frozen=True)
class PrepareHooks:
    """Injectable callouts for unit preparation and stale-PR detection."""

    resolve_tool: Callable[..., list[PinEdit] | None] | None = None
    bot_prs: Callable[..., list[dict[str, Any]]] | None = None
    lookup_digest: Callable[[str, str], str | None] | None = None


@dataclass(frozen=True)
class PrepareContext:
    """Shared per-run configuration and state for preparing bump units."""

    policy: dict[str, Any]
    now: dt.datetime
    out: Path
    dry_run: bool = False
    taken: Collection[str] = ()
    batch_mode: str = ""
    ctx: RunContext = field(default_factory=RunContext)
    hooks: PrepareHooks = field(default_factory=PrepareHooks)


def run_hooks(
    policy: dict[str, Any], ready: list[tuple[dict[str, Any], dict[str, Any], Any]]
) -> None:
    """Run the policy's afterBump commands; each reads the bump from VERSION_BUMP_READY."""
    payload = [
        {"name": row["tool"], "version": row["target"], "tool": tool}
        for row, tool, _ in ready
    ]
    env = {"VERSION_BUMP_READY": json.dumps(payload)}
    for argv in policy.get("afterBump", []):
        runtime.run(argv, env=env)


def changed_paths() -> list[str]:
    """Tracked files the bump rewrote; a bump never adds a file."""
    return runtime.run(["git", "diff", "--name-only", "-z"]).split("\0")[:-1]


def apply_bump(
    bump: dict[str, Any],
    ready: list[Ready],
    out: Path,
    policy: dict[str, Any],
) -> None:
    """Rewrite every ready pin of one bump, run the hooks and capture the changed files."""
    try:
        for _, _, edits in ready:
            pins.rewrite(edits)
        run_hooks(policy, ready)
        paths = changed_paths()
        dest = out / "bumps" / bump["name"] / "files"
        dest.mkdir(parents=True, exist_ok=True)
        for i, p in enumerate(paths):
            shutil.copyfile(p, dest / str(i))
        bump["paths"] = paths
    finally:
        tracked = changed_paths()
        if tracked:
            runtime.run(["git", "restore", "--source=HEAD", "--", *tracked])


def finish_bump(
    bump: dict[str, Any],
    ready: list[Ready],
    run: PrepareContext,
) -> None:
    """Write one bump's ready pins and record its outcome on the bump and its rows."""
    bump["targets"] = policy_mod.targets_marker([r for r, _, _ in ready])
    if run.dry_run:
        bump["outcome"] = "dry-run"
    else:
        try:
            apply_bump(bump, ready, run.out, run.policy)
            bump["outcome"] = "prepared"
        except TOOL_ERRORS as exc:
            bump["outcome"], bump["detail"] = "failed", failure_text(exc)
    for row, _, _ in ready:
        row["bump"] = bump["name"]
        row["outcome"] = bump["outcome"]
        if bump.get("detail"):
            row["detail"] = bump["detail"]


def stale_bump(
    bump: dict[str, Any],
    dry_run: bool,
    *,
    list_prs: Callable[..., list[dict[str, Any]]] | None = None,
) -> bool:
    """Mark bump stale when the bot still holds an open pull request on its branch."""
    fetch_prs = list_prs or github_pr.bot_prs
    stale = fetch_prs(bump["branch"])
    if not stale:
        return False
    bump["targets"] = policy_mod.targets_marker([])
    bump["stalePr"] = stale[0]["number"]
    bump["outcome"] = "dry-run" if dry_run else "stale-pr"
    return True


def resolve_unit(
    unit: str,
    names: list[str],
    tools: dict[str, dict[str, Any]],
    run: PrepareContext,
    work: Path,
) -> tuple[list[dict[str, Any]], list[Ready]]:
    resolve_fn = run.hooks.resolve_tool or resolve_mod.resolve_tool
    res_ctx = resolve_mod.ResolveContext(
        policy=run.policy,
        now=run.now,
        ctx=run.ctx,
        lookup_digest=run.hooks.lookup_digest or verify.oci_digest,
    )
    rows: list[dict[str, Any]] = []
    ready: list[Ready] = []
    for name in names:
        tool = tools[name]
        row: dict[str, Any] = {
            "tool": name,
            "bump": unit,
            "group": unit,
            "class": tool.get("class"),
            "file": tool.get("file"),
        }
        try:
            edits = resolve_fn(row, tool, work / name, res_ctx)
            if edits is not None:
                ready.append((row, tool, edits))
        except RateLimitedError as exc:
            row["outcome"], row["detail"] = "deferred", str(exc)
        except TOOL_ERRORS as exc:
            row["outcome"], row["detail"] = "failed", failure_text(exc)
        rows.append(row)
        print(json.dumps({k: v for k, v in row.items() if k != "edits"}), flush=True)
        for edit in row.get("edits", []):
            print(f"  {edit['path']}: {edit['old']} -> {edit['new']}")
    return rows, ready


def split_reason(row: dict[str, Any], *, batch_mode: str = "") -> str | None:
    if row.get("manifestChanges"):
        return "changed-manifest"
    if row.get("securityBypass"):
        return "security-fix"
    if policy_mod.is_major(row):
        return "major"
    if batch_mode:
        if row.get("cryptoVerified") is False:
            return "unverified-checksum"
        if policy_mod.effective_trust_tier(row) == "community":
            return "community-review"
    return None


def split_bumps(
    ready: list[Ready], run: PrepareContext
) -> tuple[list[dict[str, Any]], list[Ready]]:
    shared = {r for r, n in Counter(map(release, ready)).items() if n > 1}
    bumps: list[dict[str, Any]] = []
    rest: list[Ready] = []
    for item in ready:
        name = item[0]["tool"]
        reason = split_reason(item[0], batch_mode=run.batch_mode)
        if reason is None or name in run.taken or release(item) in shared:
            rest.append(item)
            continue
        own = policy_mod.new_bump(name, [name])
        own["split"] = reason
        finish_bump(own, [item], run)
        bumps.append(own)
    return bumps, rest


def group_bump(
    group: dict[str, Any],
    unsplit_rows: list[dict[str, Any]],
    rest: list[Ready],
    run: PrepareContext,
) -> dict[str, Any]:
    if rest:
        finish_bump(group, rest, run)
    elif all(r["outcome"] in {"current", "held-by-cooldown"} for r in unsplit_rows):
        stale_bump(group, run.dry_run, list_prs=run.hooks.bot_prs)
    group.setdefault("targets", policy_mod.targets_marker([]))
    group.setdefault("outcome", "none")
    return group


def stale_split_bumps(
    unsplit_rows: list[dict[str, Any]], run: PrepareContext
) -> list[dict[str, Any]]:
    bumps: list[dict[str, Any]] = []
    for row in unsplit_rows:
        name = row["tool"]
        if name in run.taken or row.get("outcome") in {"failed", "deferred"}:
            continue
        own = policy_mod.new_bump(name, [name])
        if stale_bump(own, run.dry_run, list_prs=run.hooks.bot_prs):
            bumps.append(own)
    return bumps


def prepare_bump(
    unit: str,
    names: list[str],
    tools: dict[str, dict[str, Any]],
    run: PrepareContext,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """One unit's bumps and rows.

    In a group, a tool whose move is major by its cooldown class, or whose release changes
    what the pin had (manifestChanges), gets its own bump on version-bump/<tool>, so the
    group's other moves keep auto-merge and the split one can be reviewed and reverted
    alone. So does a security fix (securityBypass), so no other row's wait from the bot's
    commit (tag_cooldown) holds it. A tool whose name is another unit's keeps its place in
    the group rather than share that unit's branch, and tools moving the same source to the
    same version (a CI pin and its convention mirrors) stay in the group's bump.
    """
    grouped = len(names) > 1 or bool(run.batch_mode)
    with tempfile.TemporaryDirectory(dir=run.out) as tmp:
        rows, ready = resolve_unit(unit, names, tools, run, Path(tmp))
        split, rest = split_bumps(ready, run) if grouped else ([], ready)
        split_tools = {bump["name"] for bump in split}
        unsplit_rows = [row for row in rows if row["tool"] not in split_tools]
        group = group_bump(policy_mod.new_bump(unit, names), unsplit_rows, rest, run)
        stale = stale_split_bumps(unsplit_rows, run) if grouped else []
    return [group, *split, *stale], rows


def write_results(out: Path, results: dict[str, Any]) -> None:
    (out / "results.json").write_text(
        json.dumps(results, indent=2) + "\n", encoding="utf-8"
    )


def run_prepare(
    args: argparse.Namespace,
    *,
    load_policy_fn: Callable[[Path], dict[str, Any]] | None = None,
    prepare_fn: Callable[..., tuple[list[dict[str, Any]], list[dict[str, Any]]]]
    | None = None,
    hooks: PrepareHooks | None = None,
) -> int:
    if not args.dry_run and changed_paths():
        raise SystemExit("prepare needs a clean tree; commit or stash first")
    loader = load_policy_fn or policy_mod.load_policy
    prep = prepare_fn or prepare_bump
    policy = loader(Path(args.policy))
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    now = parse_date(args.now) if args.now else dt.datetime.now(dt.UTC)
    tools = policy_mod.selected_tools(policy, args.only)
    ctx = RunContext()
    rows: list[dict[str, Any]] = []
    bumps: list[dict[str, Any]] = []
    raw_batch = getattr(args, "batch", "")
    requested_batch = (
        policy_mod.parse_batch_mode(raw_batch)
        if raw_batch
        else policy_mod.parse_batch_mode(policy.get("batch"))
    )
    effective_batch = "" if args.only.strip() else requested_batch
    taken = set(policy_mod.batch_units(policy["tools"], effective_batch))
    run = PrepareContext(
        policy=policy,
        now=now,
        out=out,
        dry_run=args.dry_run,
        taken=taken,
        batch_mode=effective_batch,
        ctx=ctx,
        hooks=hooks or PrepareHooks(),
    )
    for unit, names in policy_mod.batch_units(tools, effective_batch).items():
        unit_bumps, unit_rows = prep(unit, names, tools, run)
        bumps += unit_bumps
        rows += unit_rows
    rows.extend(
        {"tool": exc["tool"], "exception": exc["reason"], "outcome": "exception"}
        for exc in policy.get("exceptions", [])
    )
    results = {
        "generatedAt": now.isoformat(),
        "repository": os.environ.get("GITHUB_REPOSITORY"),
        "policy": args.policy,
        "prNotes": policy.get("prNotes", []),
        "tools": rows,
        "bumps": bumps,
        "githubApiCalls": dict(ctx.api_calls),
    }
    print(json.dumps({"event": "github-api-calls", **ctx.api_calls}), flush=True)
    write_results(out, results)
    return 0
