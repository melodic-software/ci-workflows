"""Pull request formatting, review-lane gates, auto-merge and summary output."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import runtime
import sources
from runtime import BumpError, RunContext, parse_date

TARGETS_MARKER = re.compile(r"<!-- version-bump-targets: (.*?) -->")
MERGEABLE_TRIES = 5
MERGEABLE_WAIT = 3.0
REVIEW_LANES = ("claude-review", "claude-security-review")
LANE_AUTHOR = "github-actions[bot]"
AUTOMATION_VERDICT_MARKER = "<!-- automation-review-pull-request -->"
PIPELINE_VERDICT_MARKERS = frozenset({AUTOMATION_VERDICT_MARKER})
PIPELINE_VERDICT_META_PAIRS = {
    AUTOMATION_VERDICT_MARKER: re.compile(
        r"^<!-- automation-review-pull-request:v1 ([^\n]+) -->$"
    ),
}
PIPELINE_VERDICT_META_RE = re.compile(
    r"^<!-- automation-review-pull-request:v1 ([^\n]+) -->$"
)
PRE_AI_PROVENANCES = frozenset(
    {
        "automation-off-deterministic",
        "degraded-deterministic",
    }
)
REVIEW_STALL_DAYS = 3
SUMMARY_COLUMNS = (
    "Tool",
    "Current",
    "Latest",
    "Released",
    "Target",
    "Days behind",
    "Cooldown",
    "Exception",
    "Outcome",
)


def pr_title(bump: dict[str, Any], rows: list[dict[str, Any]]) -> str:
    if len(rows) == 1:
        return f"chore(deps): bump {rows[0]['tool']} to {rows[0]['target']}"
    return f"chore(deps): bump {len(rows)} {bump['name']} pins"


def manifest_table(rows: list[dict[str, Any]]) -> str:
    """The installer facts each row's bump changes, as a table, or nothing."""
    cells = [
        (r["tool"], c["field"], c["old"], c["new"])
        for r in rows
        for c in r.get("manifestChanges", [])
    ]
    if not cells:
        return ""
    lines = [
        "",
        "",
        "This release changes what the pin had, so this bump waits for review:",
        "",
        "| Tool | Field | Old | New |",
        "|---|---|---|---|",
        *(
            "| " + " | ".join(v.replace("|", "\\|") for v in cell) + " |"
            for cell in cells
        ),
    ]
    return "\n".join(lines)


def pr_body(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    workflow_url: str,
    policy_path: str,
    notes: list[str],
) -> str:
    summary = "\n".join(
        f"- {r['tool']} {r['current']} -> {r['target']} ([release]({r['releaseUrl']})),"
        + (
            f" a {r['class']} release that fixes {', '.join(r['securityBypass'])}, the"
            " GitHub-reviewed security advisories its pin is affected by, so it skips the"
            " cooldown"
            if r.get("securityBypass")
            else f" a {r['class']} release past its {r['targetCooldown']}-day cooldown"
        )
        for r in rows
    ) + manifest_table(rows)
    changes = "\n".join(
        f"- `{e['path']}`: `{e['old']}` -> `{e['new']}`"
        for r in rows
        for e in r["edits"]
    )
    verification = "\n".join(f"- {r['tool']}: {r['verification']}" for r in rows)
    files = "\n".join(f"- `{p}`" for p in bump["paths"])
    note_lines = "".join(f"- {n}\n" for n in notes)
    return f"""No related issue: scheduled pin bump under `{policy_path}`.

## Summary

{summary}

## Fix

{changes}

Files:
{files}

## Verification

{verification}
{note_lines}
## Related

- Opened by {workflow_url}

<!-- version-bump-targets: {bump["targets"]} -->
"""


def bot_prs(branch: str, repo: str | None = None) -> list[dict[str, Any]]:
    """Open same-repository pull requests from branch authored by a bot account.

    `gh pr list --head` matches the branch name only, so a fork's branch of the same
    name is filtered out here.
    """
    fields = "number,title,body,mergeable,isCrossRepository,author"
    args = ["gh", "pr", "list", "--head", branch, "--state", "open", "--json", fields]
    if repo:
        args += ["-R", repo]
    prs: list[dict[str, Any]] = json.loads(runtime.run(args))
    return [p for p in prs if not p["isCrossRepository"] and p["author"].get("is_bot")]


def own_prs(
    branch: str,
    repo: str,
    app_slug: str,
    *,
    list_prs: Callable[..., list[dict[str, Any]]] | None = None,
) -> list[dict[str, Any]]:
    """The bot's own pull requests from branch: gh names an App author app/<slug>.

    GitHub computes `mergeable` in the background and reports UNKNOWN until it has, as it
    does right after another merge moves the base; a conflicting pull request read then
    would be left as it is. So an UNKNOWN pull request is read again, a few seconds apart.
    """
    fetch_prs = list_prs or bot_prs
    logins = {f"app/{app_slug}", f"{app_slug}[bot]"}
    for _ in range(MERGEABLE_TRIES - 1):
        prs = [p for p in fetch_prs(branch, repo) if p["author"]["login"] in logins]
        if not prs or prs[0].get("mergeable") != "UNKNOWN":
            return prs
        time.sleep(MERGEABLE_WAIT)
    return [p for p in fetch_prs(branch, repo) if p["author"]["login"] in logins]


def tag_cooldown(rows: list[dict[str, Any]]) -> int:
    """Longest cooldown among a bump's author-dated rows, run again from the bot's commit."""
    author_dated = sources.author_dated()
    return max(
        (int(r["targetCooldown"]) for r in rows if r.get("sourceType") in author_dated),
        default=0,
    )


def _pipeline_verdict_meta(sha: str, body: str) -> dict[str, str] | None:
    """The metadata of a pipeline verdict comment on ``sha``, else None."""
    lines = body.splitlines()
    if len(lines) < 2:
        return None
    meta_re = PIPELINE_VERDICT_META_PAIRS.get(lines[0])
    if meta_re is None:
        return None
    match = meta_re.match(lines[1])
    if not match:
        return None
    meta = dict(pair.split("=", 1) for pair in match.group(1).split() if "=" in pair)
    return meta if meta.get("sha") == sha else None


def _pipeline_verdict_lane_clean(lane: str, sha: str, body: str) -> bool:
    meta = _pipeline_verdict_meta(sha, body)
    if meta is None or meta.get("outcome") != "pass":
        return False
    prefix = "code" if lane == "claude-review" else "security"
    return (
        meta.get(prefix) == "pass"
        and meta.get(f"{prefix}_findings") == "0"
        and meta.get(f"{prefix}_provenance", "none") not in PRE_AI_PROVENANCES
    )


def unreviewed_lanes(
    pr: int, repo: str, sha: str, ctx: RunContext | None = None
) -> list[str]:
    """The AI review lanes without a clean, complete verdict on ``sha`` of the pull request.

    Counts either an automation pull-request review sticky verdict comment by LANE_AUTHOR opening with
    ``<!-- automation-review-pull-request -->`` and ``<!-- automation-review-pull-request:v1 ... -->``
    showing ``outcome=pass``, zero findings, and non-degraded provenance for ``sha``, or a
    legacy pr-review-cli ``<!-- claude-lane-reviewed-head lane=<lane> sha=<sha> -->`` comment
    whose status line reads ``**<lane>** reviewed `<sha>`: ...; 0 finding(s), ...``.
    Where verdict comments name ``sha``, every one of them must be clean and the legacy
    comments are ignored.
    """
    if ctx is not None:
        ctx.api_calls["rest"] += 1
    lines = runtime.run(
        [
            *["gh", "api", "--paginate", f"repos/{repo}/issues/{pr}/comments"],
            *["--jq", f'.[] | select(.user.login == "{LANE_AUTHOR}") | .body | @json'],
        ]
    )
    bodies = [json.loads(line) for line in lines.splitlines() if line]
    verdicts = [b for b in bodies if _pipeline_verdict_meta(sha, b) is not None]

    def clean(lane: str, body: str) -> bool:
        head, _, rest = body.partition("\n")
        status = re.compile(
            rf"^\*\*{re.escape(lane)}\*\* reviewed `{sha}`: [^\n]*; 0 finding\(s\), ",
            re.MULTILINE,
        )
        marker = f"<!-- claude-lane-reviewed-head lane={lane} sha={sha} -->"
        return head == marker and bool(status.search(rest))

    if verdicts:
        return [
            lane
            for lane in REVIEW_LANES
            if not all(_pipeline_verdict_lane_clean(lane, sha, b) for b in verdicts)
        ]
    return [lane for lane in REVIEW_LANES if not any(clean(lane, b) for b in bodies)]


def disarm_auto_merge(pr: int, repo: str) -> None:
    """Drop any auto-merge arm a rebuilt pull request still carries from an earlier target.

    gh fails where no arm exists; that failure is accepted only once the pull request reads
    back with no arm, so any other failure leaves the run red instead of the old arm live.
    """
    proc = runtime.run_raw(["gh", "pr", "merge", str(pr), "-R", repo, "--disable-auto"])
    if proc.returncode == 0:
        return
    armed = runtime.run(
        [
            *["gh", "pr", "view", str(pr), "-R", repo],
            *["--json", "autoMergeRequest", "--jq", ".autoMergeRequest != null"],
        ]
    ).strip()
    if armed != "false":
        raise BumpError(
            f"could not disable auto-merge on #{pr}: {proc.stderr.strip()[-400:]}"
        )


def arm_auto_merge(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    repo: str,
    tip: dict[str, Any],
    *,
    check_lanes: Callable[[int, str, str], list[str]] | None = None,
) -> None:
    """Arm auto-merge, except while a tag source in the bump is still inside its cooldown.

    A tag's commit date (and the module proxy's .info Time for a git-sourced module) is set
    by whoever made the commit, so for those sources the cooldown also runs from the bot's
    own commit, whose date GitHub sets. A bump is armed only once both AI review lanes have
    posted a complete verdict with no finding on the branch tip (unreviewed_lanes): the
    required checks do not wait for the lanes, so a later run arms it once both have; a tip
    still unreviewed after REVIEW_STALL_DAYS fails the bump, so the run's failure alert says
    the lanes are stalled (a usage limit, a broken lane) instead of updates stopping quietly. A bump
    whose release changes what the pin had (manifestChanges: a winget-pkgs installer fact, or a
    provenance attestation the pinned npm or PyPI release carried) is never armed: the new
    install differs from the one the lock was adopted with. A bump with a tool that failed this
    run in any of its rows' policy groups (failedTools) is never armed, split bumps included,
    so a group's other rows do not merge without it.
    """
    lanes_fn = check_lanes or unreviewed_lanes
    missing = lanes_fn(bump["pr"], repo, tip["sha"])
    changed = sorted({c["field"] for r in rows for c in r.get("manifestChanges", [])})
    failed = bump.get("failedTools", [])
    held = (
        f"waits for {' and '.join(missing)} on {tip['sha'][:12]}"
        if missing
        else f"the release changes {', '.join(changed)}; waits for review"
        if changed
        else f"{', '.join(failed)} failed in this run; waits for the whole group"
        if failed
        else None
    )
    if held:
        disarm_auto_merge(bump["pr"], repo)
        bump["autoMerge"] = False
        bump["detail"] = held
        age = dt.datetime.now(dt.UTC) - parse_date(tip["date"])
        if missing and age >= dt.timedelta(days=REVIEW_STALL_DAYS):
            raise BumpError(
                f"{held} for {age.days} days; check the AI review lanes (usage limit or failure)"
            )
        return
    wait = int(bump.get("tagCooldown", 0))
    if wait:
        age = dt.datetime.now(dt.UTC) - parse_date(tip["date"])
        if age.total_seconds() < wait * 86400:
            disarm_auto_merge(bump["pr"], repo)
            bump["autoMerge"] = False
            bump["detail"] = "auto-merge waits for the cooldown from first sighting"
            return
    runtime.run(
        [
            *["gh", "pr", "merge", str(bump["pr"]), "-R", repo, "--auto", "--squash"],
            *["--match-head-commit", tip["sha"]],
        ]
    )
    bump["autoMerge"] = True


def render_summary(results: dict[str, Any]) -> str:
    lines = [
        "## Version bumps",
        "",
        "| " + " | ".join(SUMMARY_COLUMNS) + " |",
        "|" + "---|" * len(SUMMARY_COLUMNS),
    ]
    for r in results["tools"]:
        cooldown = (
            f"{r['cooldownDays']}d{' (held)' if r.get('cooldownApplied') else ''}"
            f"{' (security fix skips it)' if r.get('securityBypass') else ''}"
            if "cooldownDays" in r
            else ""
        )
        outcome = r.get("outcome", "")
        if r.get("pr"):
            outcome += f" #{r['pr']}"
        if r.get("detail"):
            outcome += f": {r['detail']}"
        latest = r.get("latest", "")
        if r.get("latestOutsideLine"):
            latest += f" ({r['latestOutsideLine']} outside the pinned line)"
        cells = [
            r["tool"],
            r.get("current", ""),
            latest,
            (r.get("latestDate") or "")[:10],
            r.get("target") or "",
            str(r.get("daysBehind", "")),
            cooldown,
            r.get("exception") or "",
            outcome.replace("|", "\\|"),
        ]
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def emit_summary(out: Path) -> int:
    results = json.loads((out / "results.json").read_text(encoding="utf-8"))
    text = render_summary(results)
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with Path(target).open("a", encoding="utf-8") as fh:
            fh.write(text)
    else:
        print(text)
    deferred = {
        r["tool"]: r.get("detail", "")
        for r in results["tools"]
        if r.get("outcome") == "deferred"
    }
    if deferred:
        reasons = "; ".join(dict.fromkeys(deferred.values()))
        print(
            f"::error::Version bump deferred by a GitHub rate limit for: {', '.join(deferred)}"
            f" ({reasons})",
            file=sys.stderr,
        )
    failed = [r["tool"] for r in results["tools"] if r.get("outcome") == "failed"]
    failed += [
        f"bump {b['name']}"
        for b in results.get("bumps", [])
        if b.get("outcome") == "failed"
    ]
    if failed:
        print(
            f"::error::Version bump failed for: {', '.join(dict.fromkeys(failed))}",
            file=sys.stderr,
        )
    return 1 if failed or deferred else 0
