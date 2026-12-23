"""GitHub API signed commits, ref updates and pull-request publishing."""

from __future__ import annotations

import argparse
import json
import os
import time
import urllib.parse
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import github_pr
import prepare as prepare_mod
import runtime
from runtime import BumpError, failure_text

SIGNER_EMAIL = runtime.GITHUB_COMMITTER
UPDATE_RULE_ERROR_MARKERS = (
    "repository rule",
    "rule violation",
    "cannot update this",
    "branch protection",
)
PUBLISHED_PR_OUTCOMES = frozenset({"pr-opened", "pr-updated"})


@dataclass(frozen=True)
class CommitSpec:
    """Inputs for creating a GitHub-signed bump commit from prepared files."""

    out: Path
    repo: str
    base: str
    title: str
    policy_path: str


@dataclass(frozen=True)
class PublishHooks:
    """Injectable callouts used during publish and stale-PR cleanup."""

    own_prs: Callable[[str, str, str], list[dict[str, Any]]] | None = None
    branch_tip: Callable[[str, str, str], dict[str, Any] | None] | None = None
    signed_commit: Callable[[dict[str, Any], CommitSpec], dict[str, Any]] | None = None
    update_ref: Callable[[str, str, str, str], None] | None = None
    delete_ref: Callable[[str, str, str], None] | None = None
    branch_restricts_updates: Callable[[str, str], bool] | None = None
    arm_auto_merge: (
        Callable[[dict[str, Any], list[dict[str, Any]], str, dict[str, Any]], None]
        | None
    ) = None
    ci_status_failed: Callable[[str, str], bool] | None = None
    sleep: Callable[[float], None] | None = None


@dataclass(frozen=True)
class PublishContext:
    """Shared per-run metadata and hooks for publishing prepared bumps."""

    out: Path
    repo: str
    base: str
    app_slug: str
    workflow_url: str
    results: dict[str, Any]
    base_branch: str
    hooks: PublishHooks = field(default_factory=PublishHooks)


def branch_tip(repo: str, branch: str, app_login: str) -> dict[str, Any] | None:
    """{sha, date} of the branch tip when this bot made it; None when absent.

    Fails on a tip carrying anyone else's commit.
    """
    proc = runtime.run_raw(
        ["gh", "api", f"repos/{repo}/branches/{branch}", "--jq", ".commit"]
    )
    if proc.returncode != 0:
        if "HTTP 404" in proc.stderr:
            return None
        raise BumpError(f"could not read {branch}: {proc.stderr.strip()}")
    tip: dict[str, Any] = json.loads(proc.stdout)
    author: dict[str, Any] = tip.get("author") or {}
    login = author.get("login")
    if login != app_login or tip["commit"]["committer"]["email"] != SIGNER_EMAIL:
        raise BumpError(
            f"{branch} carries a commit not made by {app_login}; merge or delete it, then re-run"
        )
    result: dict[str, Any] = {
        "sha": tip["sha"],
        "date": tip["commit"]["committer"]["date"],
    }
    parents = tip.get("parents") or []
    if parents and isinstance(parents[0], dict) and parents[0].get("sha"):
        result["parent"] = parents[0]["sha"]
    return result


def ci_status_failed(repo: str, sha: str) -> bool:
    """True when the newest completed CI Status check run on sha ended in failure."""
    proc = runtime.run_raw(
        [
            "gh",
            "api",
            f"repos/{repo}/commits/{sha}/check-runs?check_name=CI+Status&filter=latest&per_page=100",
            "--jq",
            ".check_runs",
        ]
    )
    if proc.returncode != 0:
        return False
    runs: list[dict[str, Any]] = json.loads(proc.stdout or "[]")
    completed = [r for r in runs if r.get("status") == "completed"]
    if not completed:
        return False
    newest = max(completed, key=lambda r: int(r.get("id") or 0))
    return newest.get("conclusion") in {"failure", "timed_out", "cancelled"}


def signed_commit(bump: dict[str, Any], spec: CommitSpec) -> dict[str, Any]:
    """Create the GitHub-signed commit; returns its {sha, date}."""
    files = spec.out / "bumps" / bump["name"] / "files"
    entries: list[dict[str, str]] = []
    index = spec.out / "bumps" / bump["name"] / "index"
    env = {"GIT_INDEX_FILE": str(index)}
    runtime.run(["git", "read-tree", spec.base], env=env)
    for i, path in enumerate(bump["paths"]):
        content = runtime.read_exact(files / str(i))
        staged = runtime.run(["git", "ls-files", "-s", "--", path]).split()
        mode = staged[0] if staged else "100644"
        entries.append({"path": path, "mode": mode, "type": "blob", "content": content})
        blob = runtime.run(
            ["git", "hash-object", "-w", "--stdin"], input_text=content
        ).strip()
        runtime.run(
            ["git", "update-index", "--add", "--cacheinfo", f"{mode},{blob},{path}"],
            env=env,
        )
    expected = runtime.run(["git", "write-tree"], env=env).strip()
    base_tree = runtime.run(["git", "rev-parse", f"{spec.base}^{{tree}}"]).strip()
    tree = json.loads(
        runtime.run(
            ["gh", "api", f"repos/{spec.repo}/git/trees", "--input", "-"],
            input_text=json.dumps({"base_tree": base_tree, "tree": entries}),
        )
    )["sha"]
    if tree != expected:
        raise BumpError(f"GitHub's tree {tree} differs from the local tree {expected}")
    message = (
        f"{spec.title}\n\nOpened by the version-bump bot under {spec.policy_path}.\n"
    )
    commit = json.loads(
        runtime.run(
            ["gh", "api", f"repos/{spec.repo}/git/commits", "--input", "-"],
            input_text=json.dumps(
                {"message": message, "tree": tree, "parents": [spec.base]}
            ),
        )
    )
    if (
        not commit["verification"]["verified"]
        or commit["committer"]["email"] != SIGNER_EMAIL
    ):
        raise BumpError(
            f"commit {commit['sha']} came back unsigned or not committed by GitHub"
        )
    return {"sha": commit["sha"], "date": commit["committer"]["date"]}


def update_ref(repo: str, branch: str, before: str, after: str) -> None:
    node = runtime.run(["gh", "api", f"repos/{repo}", "--jq", ".node_id"]).strip()
    query = (
        "mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {"
        " updateRefs(input: {repositoryId: $repo, refUpdates: [{name: $name, beforeOid: $before,"
        " afterOid: $after, force: true}]}) { clientMutationId } }"
    )
    runtime.run(
        [
            *["gh", "api", "graphql", "-f", f"query={query}", "-f", f"repo={node}"],
            *["-f", f"name=refs/heads/{branch}", "-f", f"before={before}"],
            *["-f", f"after={after}"],
        ]
    )


def branch_restricts_updates(repo: str, branch: str) -> bool:
    """True when GitHub reports an active `update` branch rule on branch."""
    encoded = urllib.parse.quote(branch, safe="")
    proc = runtime.run_raw(["gh", "api", f"repos/{repo}/rules/branches/{encoded}"])
    if proc.returncode != 0:
        return False
    rules: Any = json.loads(proc.stdout or "[]")
    return isinstance(rules, list) and any(
        isinstance(rule, dict) and rule.get("type") == "update" for rule in rules
    )


def _is_update_rule_error(exc: BaseException) -> bool:
    lowered = str(exc).lower()
    return any(marker in lowered for marker in UPDATE_RULE_ERROR_MARKERS)


def delete_ref(repo: str, branch: str, before: str) -> None:
    """Atomically delete refs/heads/<branch> only when it still points at before."""
    update_ref(repo, branch, before, "0" * 40)


def _confirm_prs_closed(prs: list[dict[str, Any]], repo: str) -> None:
    """Ensure any prior bot PRs closed cleanly after branch deletion."""
    for pr in prs:
        number = str(pr["number"])
        proc = runtime.run_raw(
            [
                "gh",
                "pr",
                "view",
                number,
                "-R",
                repo,
                "--json",
                "state",
                "--jq",
                ".state",
            ]
        )
        if proc.returncode == 0 and proc.stdout.strip() == "OPEN":
            runtime.run(["gh", "pr", "close", number, "-R", repo])


def close_stale(
    bump: dict[str, Any],
    repo: str,
    app_slug: str,
    *,
    hooks: PublishHooks | None = None,
) -> None:
    """Close the bot's pull request for pins now current; its branch goes with it."""
    active = hooks or PublishHooks()
    tip_fn = active.branch_tip or branch_tip
    own_fn = active.own_prs or github_pr.own_prs
    branch = bump["branch"]
    tip_fn(repo, branch, f"{app_slug}[bot]")
    if bump["stalePr"] not in {p["number"] for p in own_fn(branch, repo, app_slug)}:
        raise BumpError(f"#{bump['stalePr']} is not this bot's pull request")
    number = str(bump["stalePr"])
    comment = (
        "Every pin in this bump is at its newest release past the cooldown, or its move"
        " now lands in its group's pull request; closing."
    )
    runtime.run(
        [
            "gh",
            "pr",
            "close",
            number,
            "-R",
            repo,
            "--comment",
            comment,
            "--delete-branch",
        ]
    )
    bump["outcome"], bump["pr"] = "stale-pr-closed", bump["stalePr"]


def checked_out_default_branch(repo: str, head: str) -> str:
    """The default branch; refuses a checkout with commits that branch does not have.

    Each bump commit is parented on the checkout and opened against the default branch, so
    a checkout ahead of it would carry those commits into the auto-merged pull request.
    """
    branch = runtime.run(
        ["gh", "api", f"repos/{repo}", "--jq", ".default_branch"]
    ).strip()
    compare = f"repos/{repo}/compare/{branch}...{head}"
    ahead = int(runtime.run(["gh", "api", compare, "--jq", ".ahead_by"]).strip())
    if ahead:
        raise SystemExit(
            f"publish needs a checkout of {branch}: HEAD is {ahead} commit(s) ahead of it"
        )
    return branch


def _update_or_recreate_branch(
    bump: dict[str, Any],
    prs: list[dict[str, Any]],
    tip: dict[str, Any] | None,
    commit: dict[str, Any],
    pub: PublishContext,
) -> bool:
    hooks = pub.hooks
    branch = bump["branch"]
    ref_fn = hooks.update_ref or update_ref
    if not tip:
        ref_fn(pub.repo, branch, "0" * 40, commit["sha"])
        return False
    try:
        ref_fn(pub.repo, branch, tip["sha"], commit["sha"])
        return False
    except BumpError as exc:
        restricts_fn = hooks.branch_restricts_updates or branch_restricts_updates
        if not (_is_update_rule_error(exc) and restricts_fn(pub.repo, branch)):
            raise
    tip_fn = hooks.branch_tip or branch_tip
    current_tip = tip_fn(pub.repo, branch, f"{pub.app_slug}[bot]")
    if current_tip is not None:
        if current_tip["sha"] != tip["sha"]:
            raise BumpError(
                f"{branch} moved from {tip['sha']} to {current_tip['sha']} before restricted-branch recovery"
            )
        delete_fn = hooks.delete_ref or delete_ref
        delete_fn(pub.repo, branch, tip["sha"])
    if prs:
        _confirm_prs_closed(prs, pub.repo)
        bump["replacedPr"] = prs[0]["number"]
    ref_fn(pub.repo, branch, "0" * 40, commit["sha"])
    return True


def publish_bump(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    pub: PublishContext,
) -> None:
    hooks = pub.hooks
    own_fn = hooks.own_prs or github_pr.own_prs
    tip_fn = hooks.branch_tip or branch_tip
    commit_fn = hooks.signed_commit or signed_commit
    arm_fn = hooks.arm_auto_merge or github_pr.arm_auto_merge
    ci_failed_fn = hooks.ci_status_failed or ci_status_failed

    branch = bump["branch"]
    title = github_pr.pr_title(bump, rows)
    bump["tagCooldown"] = github_pr.tag_cooldown(rows)
    prs = own_fn(branch, pub.repo, pub.app_slug)
    tip = tip_fn(pub.repo, branch, f"{pub.app_slug}[bot]")
    marker = github_pr.TARGETS_MARKER.search(prs[0].get("body") or "") if prs else None
    stale_failed = bool(
        tip
        and tip.get("parent")
        and tip["parent"] != pub.base
        and ci_failed_fn(pub.repo, tip["sha"])
    )
    if (
        prs
        and tip
        and marker
        and marker.group(1) == bump["targets"]
        and prs[0]["mergeable"] != "CONFLICTING"
        and not stale_failed
    ):
        bump["outcome"], bump["pr"] = "already-open", prs[0]["number"]
        try:
            github_pr.sync_failed_tools(prs[0], bump.get("failedTools", []), pub.repo)
        finally:
            arm_fn(bump, rows, pub.repo, tip)
        if prs[0]["mergeable"] == "UNKNOWN":
            unknown = f"mergeable still UNKNOWN after {github_pr.MERGEABLE_TRIES} reads"
            bump["detail"] = "; ".join(filter(None, (bump.get("detail"), unknown)))
        return
    spec = CommitSpec(
        out=pub.out,
        repo=pub.repo,
        base=pub.base,
        title=title,
        policy_path=pub.results["policy"],
    )
    commit = commit_fn(bump, spec)
    if prs:
        github_pr.disarm_auto_merge(prs[0]["number"], pub.repo)
    recreated = _update_or_recreate_branch(bump, prs, tip, commit, pub)
    body = pub.out / "bumps" / bump["name"] / "body.md"
    body.parent.mkdir(parents=True, exist_ok=True)
    text = github_pr.pr_body(
        bump, rows, pub.workflow_url, pub.results["policy"], pub.results["prNotes"]
    )
    body.write_text(text, encoding="utf-8")
    if prs and not recreated:
        number = prs[0]["number"]
        runtime.run(
            [
                *["gh", "pr", "edit", str(number), "-R", pub.repo],
                *["--title", title, "--body-file", str(body)],
            ]
        )
        bump["outcome"] = "pr-updated"
    else:
        url = runtime.run(
            [
                *["gh", "pr", "create", "-R", pub.repo, "--base", pub.base_branch],
                *["--head", branch],
                *["--title", title, "--body-file", str(body)],
            ]
        ).strip()
        number = int(url.rsplit("/", 1)[-1])
        bump["outcome"] = "pr-opened"
    bump["pr"] = number
    arm_fn(bump, rows, pub.repo, commit)


def failed_in_group(results: dict[str, Any], name: str) -> list[str]:
    """The tools that failed this run in any policy group bump name's rows came from.

    A split bump is named after its tool, but its row keeps the group it was resolved in. Rows
    of a bump that failed to publish earlier in the run count as failed too.
    """
    rows = results["tools"]
    groups = {name} | {r.get("group", name) for r in rows if r.get("bump") == name}
    return sorted(
        r["tool"]
        for r in rows
        if r.get("outcome") == "failed" and r.get("group", r.get("bump")) in groups
    )


def _parse_publish_throttle(args: argparse.Namespace) -> tuple[int, float]:
    max_prs = int(getattr(args, "max_prs_per_run", 0) or 0)
    pr_delay = float(getattr(args, "pr_delay_seconds", 0.0) or 0.0)
    if max_prs < 0:
        raise SystemExit(f"--max-prs-per-run must be >= 0 (got {max_prs})")
    if pr_delay < 0:
        raise SystemExit(f"--pr-delay-seconds must be >= 0 (got {pr_delay})")
    return max_prs, pr_delay


def _propagate_bump_outcome(bump: dict[str, Any], rows: list[dict[str, Any]]) -> None:
    for row in rows:
        row["outcome"], row["pr"] = bump["outcome"], bump.get("pr")
        if bump.get("detail"):
            row["detail"] = bump["detail"]
    print(
        json.dumps(
            {k: bump.get(k) for k in ("name", "targets", "outcome", "pr", "detail")}
        ),
        flush=True,
    )


@dataclass
class _PublishRunner:
    pub: PublishContext
    do_close: Callable[[dict[str, Any], str, str], None]
    do_publish: Callable[[dict[str, Any], list[dict[str, Any]], PublishContext], None]
    sleep_fn: Callable[[float], None]
    max_prs: int
    pr_delay: float
    published_prs: int = 0
    need_delay: bool = False

    def run_one(self, bump: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        try:
            if bump["outcome"] == "stale-pr":
                self.do_close(bump, self.pub.repo, self.pub.app_slug)
            elif self.max_prs > 0 and self.published_prs >= self.max_prs:
                bump["outcome"] = "rate-capped"
                bump["detail"] = (
                    f"deferred to next run (max-prs-per-run={self.max_prs})"
                )
            else:
                if self.need_delay and self.pr_delay > 0:
                    self.sleep_fn(self.pr_delay)
                    self.need_delay = False
                self.do_publish(bump, rows, self.pub)
                if bump.get("outcome") in PUBLISHED_PR_OUTCOMES:
                    self.published_prs += 1
                    self.need_delay = True
        except prepare_mod.TOOL_ERRORS as exc:
            bump["outcome"], bump["detail"] = "failed", failure_text(exc)


def run_publish(
    args: argparse.Namespace,
    *,
    hooks: PublishHooks | None = None,
    close_fn: Callable[[dict[str, Any], str, str], None] | None = None,
    publish_fn: Callable[[dict[str, Any], list[dict[str, Any]], PublishContext], None]
    | None = None,
) -> int:
    out = Path(args.out).resolve()
    results = json.loads((out / "results.json").read_text(encoding="utf-8"))
    repo = os.environ["GITHUB_REPOSITORY"]
    base = runtime.run(["git", "rev-parse", "HEAD"]).strip()
    base_branch = checked_out_default_branch(repo, base)
    workflow_url = os.environ.get("RUN_URL", "the version-bump workflow")
    active_hooks = hooks or PublishHooks()
    max_prs, pr_delay = _parse_publish_throttle(args)
    pub = PublishContext(
        out=out,
        repo=repo,
        base=base,
        app_slug=args.app_slug,
        workflow_url=workflow_url,
        results=results,
        base_branch=base_branch,
        hooks=active_hooks,
    )
    runner = _PublishRunner(
        pub=pub,
        do_close=close_fn or close_stale,
        do_publish=publish_fn or publish_bump,
        sleep_fn=active_hooks.sleep or time.sleep,
        max_prs=max_prs,
        pr_delay=pr_delay,
    )
    for bump in results["bumps"]:
        if bump.get("outcome") not in {"prepared", "stale-pr"}:
            continue
        rows = [
            r
            for r in results["tools"]
            if r.get("bump") == bump["name"] and r.get("outcome") == "prepared"
        ]
        bump["failedTools"] = failed_in_group(results, bump["name"])
        runner.run_one(bump, rows)
        _propagate_bump_outcome(bump, rows)
    prepare_mod.write_results(out, results)
    return 0
