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
    return runtime.run(["git", "diff", "--name-only"]).split()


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
        tracked = runtime.run(["git", "diff", "--name-only"]).split()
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
    same version (a CI pin and its convention mirrors) never split apart.
    """
    resolve_fn = run.hooks.resolve_tool or resolve_mod.resolve_tool
    list_prs = run.hooks.bot_prs or github_pr.bot_prs
    res_ctx = resolve_mod.ResolveContext(
        policy=run.policy,
        now=run.now,
        ctx=run.ctx,
        lookup_digest=run.hooks.lookup_digest or verify.oci_digest,
    )
    grouped = len(names) > 1
    rows: list[dict[str, Any]] = []
    ready: list[Ready] = []
    with tempfile.TemporaryDirectory(dir=run.out) as tmp:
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
                edits = resolve_fn(row, tool, Path(tmp) / name, res_ctx)
                if edits is not None:
                    ready.append((row, tool, edits))
            except RateLimitedError as exc:
                row["outcome"], row["detail"] = "deferred", str(exc)
            except TOOL_ERRORS as exc:
                row["outcome"], row["detail"] = "failed", failure_text(exc)
            rows.append(row)
            print(
                json.dumps({k: v for k, v in row.items() if k != "edits"}), flush=True
            )
            for edit in row.get("edits", []):
                print(f"  {edit['path']}: {edit['old']} -> {edit['new']}")

        def release(item: Ready) -> tuple[str, str]:
            row, tool, _ = item
            return json.dumps(tool.get("source"), sort_keys=True), row["target"]

        shared = {r for r, n in Counter(map(release, ready)).items() if n > 1}
        split = [
            i
            for i in ready
            if grouped
            and i[0]["tool"] not in run.taken
            and release(i) not in shared
            and (
                policy_mod.is_major(i[0])
                or i[0].get("manifestChanges")
                or i[0].get("securityBypass")
            )
        ]
        rest = [i for i in ready if i not in split]
        bumps: list[dict[str, Any]] = []
        for item in split:
            own = policy_mod.new_bump(item[0]["tool"], [item[0]["tool"]])
            own["split"] = (
                "changed-manifest"
                if item[0].get("manifestChanges")
                else "security-fix"
                if item[0].get("securityBypass")
                else "major"
            )
            finish_bump(own, [item], run)
            bumps.append(own)
        group = policy_mod.new_bump(unit, names)
        if rest:
            finish_bump(group, rest, run)
        elif all(
            r["outcome"] in {"current", "held-by-cooldown"}
            for r in rows
            if all(r is not i[0] for i in split)
        ):
            stale_bump(group, run.dry_run, list_prs=list_prs)
        group.setdefault("targets", policy_mod.targets_marker([]))
        group.setdefault("outcome", "none")
        bumps.insert(0, group)
        if grouped:
            split_tools = {i[0]["tool"] for i in split}
            for row in rows:
                name = row["tool"]
                if (
                    name in split_tools
                    or name in run.taken
                    or row.get("outcome") in {"failed", "deferred"}
                ):
                    continue
                own = policy_mod.new_bump(name, [name])
                if stale_bump(own, run.dry_run, list_prs=list_prs):
                    bumps.append(own)
    return bumps, rows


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
    taken = set(policy_mod.group_units(policy["tools"]))
    run = PrepareContext(
        policy=policy,
        now=now,
        out=out,
        dry_run=args.dry_run,
        taken=taken,
        ctx=ctx,
        hooks=hooks or PrepareHooks(),
    )
    for unit, names in policy_mod.group_units(tools).items():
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
