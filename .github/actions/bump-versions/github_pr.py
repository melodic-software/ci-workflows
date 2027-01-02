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

RENDER_PR_TEXT = Path(__file__).parents[2] / "scripts" / "render-pr-text.mjs"
TARGETS_MARKER = re.compile(r"<!-- version-bump-targets: (.*?) -->")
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
    {"automation-off-deterministic", "degraded-deterministic"}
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


def _text_rules_dir() -> str:
    try:
        return str(policy_mod.standards_checkout())
    except BumpError as error:
        reason = " ".join(str(error).split())
        print(
            f"::warning::The names of the text rules could not be downloaded,"
            f" so this pull request text takes them from the ids: {reason}",
            flush=True,
        )
        return ""


def pr_title(bump: dict[str, Any], rows: list[dict[str, Any]]) -> str:
    if len(rows) == 1:
        return f"chore(deps): bump {rows[0]['tool']} to {rows[0]['target']}"
    return f"chore(deps): bump {len(rows)} {bump['name']} pins"


def manifest_table(rows: list[dict[str, Any]]) -> str:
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


def pr_body(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    workflow_url: str,
    policy_path: str,
    notes: list[str],
) -> str:
    summary = (
        "\n".join(
            f"- {r['tool']} {r['current']} -> {r['target']} ([release]({r['releaseUrl']})),"
            + (
                f" a {r['class']} release that fixes {', '.join(r['securityBypass'])}, the"
                " GitHub-reviewed security advisories its pin is affected by, so it skips the"
                " cooldown"
                if r.get("securityBypass")
                else f" a {r['class']} release past its {r['targetCooldown']}-day cooldown"
            )
            for r in rows
        )
        + manifest_table(rows)
        or "- No version changed."
    )
    changes = (
        "\n".join(
            f"- `{e['path']}`: `{e['old']}` -> `{e['new']}`"
            for r in rows
            for e in r["edits"]
        )
        or "- No pin changed."
    )
    checked = [f"- {r['tool']}: {r['verification']}" for r in rows if r["verification"]]
    unverified = [
        f"{r['tool']}: {r.get('unverified') or 'nothing was checked.'}"
        for r in rows
        if r.get("unverified") or not r["verification"]
    ]
    files = "\n".join(f"- `{p}`" for p in bump["paths"])
    text = {
        "summary": "\n\n".join(
            [
                summary,
                changes,
                f"Files:\n{files}",
                *notes,
                f"Opened by {workflow_url} as a scheduled pin bump under `{policy_path}`.",
            ]
        ),
        "verification": "\n".join(checked),
        "unverified": unverified,
        "marker": f"<!-- version-bump-targets: {bump['targets']} -->",
    }
    rendered = runtime.run_raw(
        ["node", str(RENDER_PR_TEXT)],
        env={"STANDARDS_DIR": _text_rules_dir()},
        input_text=json.dumps(text),
    )
    if rendered.returncode != 0:
        raise BumpError(f"{RENDER_PR_TEXT.name} failed: {rendered.stderr.strip()}")
    if rendered.stderr:
        print(rendered.stderr.strip(), flush=True)
    return rendered.stdout


def bot_prs(branch: str, repo: str | None = None) -> list[dict[str, Any]]:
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
    fetch_prs = list_prs or bot_prs
    logins = _app_logins(app_slug)
    for _ in range(MERGEABLE_TRIES - 1):
        prs = [p for p in fetch_prs(branch, repo) if p["author"]["login"] in logins]
        if not prs or prs[0].get("mergeable") != "UNKNOWN":
            return prs
        time.sleep(MERGEABLE_WAIT)
    return [p for p in fetch_prs(branch, repo) if p["author"]["login"] in logins]


def tag_cooldown(rows: list[dict[str, Any]]) -> int:
    author_dated = sources.author_dated()
    return max(
        (int(r["targetCooldown"]) for r in rows if r.get("sourceType") in author_dated),
        default=0,
    )


def _pipeline_verdict_meta(sha: str, body: str) -> dict[str, str] | None:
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


def can_skip_ai_review(rows: list[dict[str, Any]], failed: list[str]) -> bool:
    if not rows or failed:
        return False
    if any(r.get("manifestChanges") for r in rows):
        return False
    return all(
        policy_mod.effective_trust_tier(r) in policy_mod.FAST_TRACK_TIERS
        and not policy_mod.is_major_gte_one(r)
        and r.get("cryptoVerified") is True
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


def _cooldown_text(row: dict[str, Any]) -> str:
    if "cooldownDays" not in row:
        return ""
    held = " (held)" if row.get("cooldownApplied") else ""
    bypassed = " (security fix skips it)" if row.get("securityBypass") else ""
    return f"{row['cooldownDays']}d{held}{bypassed}"


def _outcome_text(row: dict[str, Any]) -> str:
    number = f" #{row['pr']}" if row.get("pr") else ""
    detail = f": {row['detail']}" if row.get("detail") else ""
    return f"{row.get('outcome', '')}{number}{detail}"


def render_summary(results: dict[str, Any]) -> str:
    lines = [
        "## Version bumps",
        "",
        "| " + " | ".join(SUMMARY_COLUMNS) + " |",
        "|" + "---|" * len(SUMMARY_COLUMNS),
    ]
    for r in results["tools"]:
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
            _cooldown_text(r),
            r.get("exception") or "",
            _outcome_text(r).replace("|", "\\|"),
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
