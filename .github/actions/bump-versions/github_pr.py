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

import policy as policy_mod
import runtime
import sources
from runtime import BumpError, RunContext, parse_date

TARGETS_MARKER = re.compile(r"<!-- version-bump-targets: (.*?) -->")
TAG_COOLDOWN_MARKER = re.compile(r"<!-- version-bump-tag-cooldown: (\d+) -->")
FAILED_TOOLS_MARKER = re.compile(r"<!-- version-bump-failed-tools: (.*?) -->\n?")
MERGEABLE_TRIES = 5
MERGEABLE_WAIT = 3.0
REVIEW_LANES = ("claude-review", "claude-security-review")
LANE_AUTHORS = ("github-actions[bot]", "melodic-automation-lanes[bot]")
BLOCKING_FINDING_RE = re.compile(
    r"^\s*-\s+\[(?:error|critical)\]\s+", re.IGNORECASE | re.MULTILINE
)
AUTOMATION_VERDICT_MARKER = "<!-- automation-review-pull-request -->"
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
MANIFEST_CHANGE_BANNER = (
    "This release changes what the pin had, so this bump waits for review:"
)
TAG_COOLDOWN_HOLD = "auto-merge waits for the cooldown from first sighting"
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
        MANIFEST_CHANGE_BANNER,
        "",
        "| Tool | Field | Old | New |",
        "|---|---|---|---|",
        *(
            "| " + " | ".join(v.replace("|", "\\|") for v in cell) + " |"
            for cell in cells
        ),
    ]
    return "\n".join(lines)


def failed_tools_marker(failed: list[str]) -> str:
    """The body line that holds a bump whose group had a tool fail, or nothing."""
    return (
        f"<!-- version-bump-failed-tools: {', '.join(failed)} -->\n" if failed else ""
    )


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
    tag_wait = int(bump.get("tagCooldown", 0))
    cooldown_marker = (
        f"\n<!-- version-bump-tag-cooldown: {tag_wait} -->" if tag_wait > 0 else ""
    )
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

<!-- version-bump-targets: {bump["targets"]} -->{cooldown_marker}
{failed_tools_marker(bump.get("failedTools", []))}"""


def sync_failed_tools(pr: dict[str, Any], failed: list[str], repo: str) -> None:
    """Rewrite an open pull request's failed-tools line when this run's failures differ, so
    arm_reviewed_pr, which sees only the pull request, holds what arm_auto_merge holds."""
    body = str(pr.get("body") or "")
    recorded = FAILED_TOOLS_MARKER.search(body)
    if (recorded.group(1) if recorded else "") == ", ".join(failed):
        return
    marker = failed_tools_marker(failed)
    text = FAILED_TOOLS_MARKER.sub("", body)
    if marker and not text.endswith("\n"):
        text += "\n"
    runtime.run(
        ["gh", "pr", "edit", str(pr["number"]), "-R", repo, "--body-file", "-"],
        input_text=text + marker,
    )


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


def _app_logins(app_slug: str) -> set[str]:
    return {f"app/{app_slug}", f"{app_slug}[bot]"}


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
    logins = _app_logins(app_slug)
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
    if len(lines) < 2 or lines[0] != AUTOMATION_VERDICT_MARKER:
        return None
    match = PIPELINE_VERDICT_META_RE.match(lines[1])
    if not match:
        return None
    meta = dict(pair.split("=", 1) for pair in match.group(1).split() if "=" in pair)
    return meta if meta.get("sha") == sha else None


def _pipeline_verdict_lane_clean(lane: str, sha: str, body: str) -> bool:
    meta = _pipeline_verdict_meta(sha, body)
    if meta is None or meta.get("outcome") != "pass":
        return False
    prefix = "code" if lane == "claude-review" else "security"
    findings = meta.get(f"{prefix}_findings")
    if not isinstance(findings, str) or not findings.isdigit():
        return False
    if BLOCKING_FINDING_RE.search(body):
        return False
    return (
        meta.get(prefix) == "pass"
        and meta.get(f"{prefix}_provenance", "none") not in PRE_AI_PROVENANCES
    )


def unreviewed_lanes(
    pr: int, repo: str, sha: str, ctx: RunContext | None = None
) -> list[str]:
    """The AI review lanes without a passing verdict on ``sha`` of the pull request.

    Counts either an automation pull-request review sticky verdict comment by a trusted lane bot
    (``LANE_AUTHORS``) opening with ``<!-- automation-review-pull-request -->`` and
    ``<!-- automation-review-pull-request:v1 ... -->`` showing ``outcome=pass``, passing lane
    status, a numeric findings count with no blocking ``[error]``/``[critical]`` findings, and
    non-degraded provenance for ``sha``, or a legacy pr-review-cli
    ``<!-- claude-lane-reviewed-head lane=<lane> sha=<sha> -->`` comment whose status line reads
    ``**<lane>** reviewed `<sha>`: ...; 0 finding(s), ...``.
    Where verdict comments name ``sha``, every one of them must pass and the legacy comments are
    ignored.
    """
    if ctx is not None:
        ctx.api_calls["rest"] += 1
    author_filter = " or ".join(f'.user.login == "{author}"' for author in LANE_AUTHORS)
    lines = runtime.run(
        [
            *["gh", "api", "--paginate", f"repos/{repo}/issues/{pr}/comments"],
            *["--jq", f".[] | select({author_filter}) | .body | @json"],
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


CRYPTO_VERIFICATION_TOKENS = (
    "sums from",
    "signature checked",
    "authenticode",
    "attested by",
    "sha256",
    "sha-256",
    "sha512",
    "slsa",
    "provenance",
    "integrity",
    "digest",
)


def is_crypto_verified(row: dict[str, Any]) -> bool:
    """True when the row passed cryptographic verification (SLSA/Authenticode/SHA-256/registry)."""
    if "cryptoVerified" in row:
        return bool(row["cryptoVerified"])
    verification = str(row.get("verification") or "").strip().lower()
    if (
        not verification
        or verification == "none"
        or verification.startswith("unverified")
    ):
        return False
    return any(token in verification for token in CRYPTO_VERIFICATION_TOKENS)


def can_skip_ai_review(rows: list[dict[str, Any]], failed: list[str]) -> bool:
    """True when every row qualifies for immediate fast-track auto-merge without AI review."""
    if not rows or failed:
        return False
    if any(r.get("manifestChanges") for r in rows):
        return False
    return all(
        policy_mod.effective_trust_tier(r) in policy_mod.FAST_TRACK_TIERS
        and not policy_mod.is_major_gte_one(r)
        and is_crypto_verified(r)
        for r in rows
    )


def _merge_or_arm(pr: int, repo: str, sha: str) -> None:
    proc = runtime.run_raw(
        [
            *["gh", "pr", "merge", str(pr), "-R", repo, "--auto", "--squash"],
            *["--match-head-commit", sha],
        ]
    )
    if proc.returncode == 0:
        return
    if "is in clean status" in proc.stderr.lower():
        runtime.run(
            [
                *["gh", "pr", "merge", str(pr), "-R", repo, "--squash"],
                *["--match-head-commit", sha],
            ]
        )
        return
    raise BumpError(f"gh pr merge --auto failed on #{pr}: {proc.stderr.strip()[-400:]}")


def _hold(bump: dict[str, Any], repo: str, detail: str) -> None:
    disarm_auto_merge(bump["pr"], repo)
    bump["autoMerge"] = False
    bump["detail"] = detail


def _within_tag_cooldown(tip_date: str, wait: int, now: dt.datetime) -> bool:
    return (now - parse_date(tip_date)).total_seconds() < wait * 86400


def arm_auto_merge(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    repo: str,
    tip: dict[str, Any],
    *,
    check_lanes: Callable[[int, str, str], list[str]] | None = None,
) -> None:
    """Arm auto-merge immediately for verified own/platform/ecosystem non-major bumps,
    or once AI review passes for community, >=1.0 major, or unverified bumps. A bump with
    manifestChanges is never armed, even after a clean AI review: someone must merge it on
    purpose (docs/adr says why)."""
    lanes_fn = check_lanes or unreviewed_lanes
    changed = sorted({c["field"] for r in rows for c in r.get("manifestChanges", [])})
    failed = bump.get("failedTools", [])
    skip_ai = can_skip_ai_review(rows, failed)
    missing = [] if skip_ai else lanes_fn(bump["pr"], repo, tip["sha"])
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
        _hold(bump, repo, held)
        age = dt.datetime.now(dt.UTC) - parse_date(tip["date"])
        if missing and age >= dt.timedelta(days=REVIEW_STALL_DAYS):
            raise BumpError(
                f"{held} for {age.days} days; check the AI review lanes (usage limit or failure)"
            )
        return
    wait = int(bump.get("tagCooldown", 0))
    if wait and _within_tag_cooldown(tip["date"], wait, dt.datetime.now(dt.UTC)):
        _hold(bump, repo, TAG_COOLDOWN_HOLD)
        return
    _merge_or_arm(bump["pr"], repo, tip["sha"])
    bump["autoMerge"] = True


def _pr_head_commit_date(pr: dict[str, Any], repo: str, head_sha: str) -> str | None:
    commits = pr.get("commits")
    if isinstance(commits, list) and commits:
        for commit in reversed(commits):
            if not isinstance(commit, dict):
                continue
            oid = commit.get("oid")
            date = commit.get("committedDate")
            if oid == head_sha and isinstance(date, str) and date:
                return date
        last = commits[-1]
        if isinstance(last, dict) and isinstance(last.get("committedDate"), str):
            return str(last["committedDate"])
    proc = runtime.run_raw(
        [
            "gh",
            "api",
            f"repos/{repo}/commits/{head_sha}",
            "--jq",
            ".commit.committer.date",
        ]
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip()
    return None


def _tag_cooldown_hold(
    pr: dict[str, Any],
    body: str,
    repo: str,
    head_sha: str,
    now: dt.datetime | None,
) -> str | None:
    cooldown_match = TAG_COOLDOWN_MARKER.search(body)
    if not cooldown_match:
        return None
    wait = int(cooldown_match.group(1))
    if wait <= 0:
        return None
    tip_date = _pr_head_commit_date(pr, repo, head_sha)
    current_time = now or dt.datetime.now(dt.UTC)
    if not tip_date or _within_tag_cooldown(tip_date, wait, current_time):
        return TAG_COOLDOWN_HOLD
    return None


def arm_reviewed_pr(
    pr_number: int,
    repo: str,
    app_slug: str,
    *,
    check_lanes: Callable[[int, str, str], list[str]] | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """Event-driven arming for an open version-bump PR once AI review passes on its head SHA."""
    fields = (
        "number,state,headRefName,headRefOid,body,isCrossRepository,author,"
        "autoMergeRequest,commits"
    )
    pr: dict[str, Any] = json.loads(
        runtime.run(["gh", "pr", "view", str(pr_number), "-R", repo, "--json", fields])
    )
    if pr.get("state") != "OPEN" or pr.get("isCrossRepository"):
        return {"armed": False, "reason": "PR is not an open same-repository PR"}
    branch = str(pr.get("headRefName") or "")
    if not branch.startswith(policy_mod.BRANCH_PREFIX):
        return {
            "armed": False,
            "reason": f"branch {branch!r} is not a version-bump branch",
        }
    author_login = str((pr.get("author") or {}).get("login") or "")
    if author_login not in _app_logins(app_slug):
        return {"armed": False, "reason": f"author {author_login!r} is not {app_slug}"}
    body = str(pr.get("body") or "")
    if not TARGETS_MARKER.search(body):
        return {
            "armed": False,
            "reason": "PR body carries no version-bump-targets marker",
        }
    if MANIFEST_CHANGE_BANNER in body:
        return {
            "armed": False,
            "reason": "PR has manifestChanges and awaits human review",
        }
    failed = FAILED_TOOLS_MARKER.search(body)
    if failed:
        return {
            "armed": False,
            "reason": f"{failed.group(1)} failed in the last run; waits for the whole group",
        }
    head_sha = str(pr.get("headRefOid") or "")
    lanes_fn = check_lanes or unreviewed_lanes
    missing = lanes_fn(pr_number, repo, head_sha)
    if missing:
        return {
            "armed": False,
            "reason": f"waits for {' and '.join(missing)} on {head_sha[:12]}",
        }
    cooldown_reason = _tag_cooldown_hold(pr, body, repo, head_sha, now)
    if cooldown_reason:
        return {"armed": False, "reason": cooldown_reason}
    _merge_or_arm(pr_number, repo, head_sha)
    return {"armed": True, "pr": pr_number, "sha": head_sha}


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
