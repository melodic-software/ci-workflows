#!/usr/bin/env python3
"""Bump pinned tool versions under a repository's version-bump policy file.

prepare  resolves each tool's newest release past its cooldown, verifies it, and (unless
         --dry-run) rewrites the pins of each bump (one tool, or the tools sharing a group),
         runs the policy's afterBump hooks and saves the changed files per bump under --out,
         restoring the tree.
publish  commits each prepared bump through the API (so GitHub signs it) to
         version-bump/<bump>, opens or updates its pull request and arms auto-merge.
summary  writes the run's measurement table and fails when any tool failed or was deferred by
         a GitHub rate limit, so a throttled run never passes quietly.

A release waits the policy's cooldownDays for its change class (own, patch, minor, major),
else the standards dependabot policy's. A tool's own cooldownDays wins, and an each: entry's
overrides give one record its own tool keys, so `cooldownDays: 1` moves an official vendor's
release a day after it publishes. The oldest release that fixes the GitHub-reviewed global
security advisories affecting the pin, read for the tool's `advisoryPackage` (default: its
source's package in its source type's ecosystem), skips the cooldown; a repository or
unreviewed advisory never does. Verification runs for every bump, and one whose release
changes what the pin had (an installer fact, a provenance attestation) waits for review.

Every run writes <out>/results.json: one row per tool with the current and latest version,
release date, days behind, the cooldown or exception applied, and the outcome, and one row
per bump with its tools, pull request and outcome.

Run from the root of the repository whose policy this is; every file named in the policy is
relative to that root, and key and CA files are relative to the policy file.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import github_pr
import policy as policy_mod
import prepare as prepare_mod
import publish as publish_mod
import resolve as resolve_mod
from github_pr import (
    MERGEABLE_TRIES,
    TARGETS_MARKER,
    bot_prs,
    disarm_auto_merge,
    pr_body,
    tag_cooldown,
    unreviewed_lanes,
)
from policy import (
    SOURCE_CONTROL,
    STANDARDS_DEPENDABOT_POLICY,
    change_class,
    cooldown_days,
    days_between,
    expand_each,
    fill,
    group_units,
    in_line,
    new_bump,
    pinned_version,
    select,
    selected_tools,
    standards_checkout,
    targets_marker,
)
from prepare import prepare_bump, run_hooks
from publish import (
    branch_tip,
    checked_out_default_branch,
    publish_bump,
    signed_commit,
    update_ref,
)
from resolve import (
    date_tags,
    list_releases,
    planned_edits,
    release_url,
    resolve_tool,
)
from runtime import (
    BumpError,
    RateLimitedError,
    lookup_sum,
    parse_sums,
    parse_version,
)
from sources.base import Release
from verify import (
    Verifier,
    apply_case,
    decoded_text,
    oci_digest,
    zip_member_digest,
)

__all__ = [
    "MERGEABLE_TRIES",
    "SOURCE_CONTROL",
    "STANDARDS_DEPENDABOT_POLICY",
    "TARGETS_MARKER",
    "BumpError",
    "RateLimitedError",
    "Release",
    "Verifier",
    "apply_case",
    "arm_auto_merge",
    "bot_prs",
    "branch_tip",
    "change_class",
    "checked_out_default_branch",
    "close_stale",
    "cmd_prepare",
    "cmd_publish",
    "cmd_summary",
    "cooldown_days",
    "date_tags",
    "days_between",
    "decoded_text",
    "disarm_auto_merge",
    "expand_each",
    "fill",
    "group_units",
    "in_line",
    "list_releases",
    "load_policy",
    "lookup_sum",
    "main",
    "new_bump",
    "oci_digest",
    "own_prs",
    "parse_sums",
    "parse_version",
    "pinned_version",
    "planned_edits",
    "pr_body",
    "prepare_bump",
    "publish_bump",
    "release_url",
    "resolve_tool",
    "run_hooks",
    "select",
    "selected_tools",
    "signed_commit",
    "standards_checkout",
    "tag_cooldown",
    "targets_marker",
    "time",
    "unreviewed_lanes",
    "update_ref",
    "with_image",
    "zip_member_digest",
]


def _prepare_hooks() -> prepare_mod.PrepareHooks:
    return prepare_mod.PrepareHooks(
        resolve_tool=resolve_tool,
        bot_prs=bot_prs,
        lookup_digest=oci_digest,
    )


def _publish_hooks() -> publish_mod.PublishHooks:
    return publish_mod.PublishHooks(
        own_prs=own_prs,
        branch_tip=branch_tip,
        signed_commit=signed_commit,
        update_ref=update_ref,
        arm_auto_merge=arm_auto_merge,
    )


def load_policy(path: Path) -> dict[str, Any]:
    return policy_mod.load_policy(path, checkout=standards_checkout)


def with_image(
    source: dict[str, Any], releases: list[Release], current: str
) -> list[Release]:
    return resolve_mod.with_image(source, releases, current, lookup_digest=oci_digest)


def own_prs(branch: str, repo: str, app_slug: str) -> list[dict[str, Any]]:
    return github_pr.own_prs(branch, repo, app_slug, list_prs=bot_prs)


def arm_auto_merge(
    bump: dict[str, Any], rows: list[dict[str, Any]], repo: str, tip: dict[str, Any]
) -> None:
    github_pr.arm_auto_merge(bump, rows, repo, tip, check_lanes=unreviewed_lanes)


def close_stale(bump: dict[str, Any], repo: str, app_slug: str) -> None:
    publish_mod.close_stale(bump, repo, app_slug, hooks=_publish_hooks())


def cmd_prepare(args: argparse.Namespace) -> int:
    return prepare_mod.run_prepare(
        args,
        load_policy_fn=load_policy,
        prepare_fn=prepare_bump,
        hooks=_prepare_hooks(),
    )


def cmd_publish(args: argparse.Namespace) -> int:
    return publish_mod.run_publish(
        args,
        hooks=_publish_hooks(),
        close_fn=close_stale,
        publish_fn=publish_bump,
    )


def cmd_summary(args: argparse.Namespace) -> int:
    return github_pr.emit_summary(Path(args.out))


def cmd_arm(args: argparse.Namespace) -> int:
    repo = args.repo or os.environ["GITHUB_REPOSITORY"]
    result = github_pr.arm_reviewed_pr(
        args.pr, repo, args.app_slug, check_lanes=unreviewed_lanes
    )
    print(json.dumps(result), flush=True)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("--policy", required=True, help="policy file, relative to the root")
    p.add_argument("--out", required=True)
    p.add_argument("--only", default="", help="comma-separated tool or group names")
    p.add_argument(
        "--dry-run", action="store_true", help="resolve and verify, write nothing"
    )
    p.add_argument(
        "--batch",
        default="",
        help="grouped PR mode: false, true/repo, or ecosystem (ignored when --only is set)",
    )
    p.add_argument("--now", help="ISO time to judge cooldowns against (tests)")
    p.set_defaults(func=cmd_prepare)
    p = sub.add_parser("publish")
    p.add_argument("--out", required=True)
    p.add_argument("--app-slug", required=True)
    p.add_argument(
        "--max-prs-per-run",
        type=int,
        default=0,
        help="cap PRs opened or updated per run (0 = unlimited)",
    )
    p.add_argument(
        "--pr-delay-seconds",
        type=float,
        default=0.0,
        help="seconds to wait between PR open/update calls (0 = no delay)",
    )
    p.set_defaults(func=cmd_publish)
    p = sub.add_parser("summary")
    p.add_argument("--out", required=True)
    p.set_defaults(func=cmd_summary)
    p = sub.add_parser("arm")
    p.add_argument("--pr", type=int, required=True)
    p.add_argument("--app-slug", required=True)
    p.add_argument("--repo", default="")
    p.set_defaults(func=cmd_arm)
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
