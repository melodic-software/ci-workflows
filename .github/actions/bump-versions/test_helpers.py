from __future__ import annotations

import datetime as dt
import json
import shutil
import subprocess
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest import mock

import policy
import publish
import runtime

needs_yq = unittest.skipUnless(
    shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
)


TEXT_RULES_DIR = Path(__file__).resolve().parents[3] / "fixtures" / "text-rules"


class TextRulesTestCase(unittest.TestCase):
    def setUp(self) -> None:
        super().setUp()
        patcher = mock.patch.object(
            policy, "standards_checkout", return_value=TEXT_RULES_DIR
        )
        patcher.start()
        self.addCleanup(patcher.stop)


def require_non_none[T](value: T | None) -> T:
    if value is None:
        raise AssertionError("expected non-None value")
    return value


def publish_context(out: Path, hooks: publish.PublishHooks) -> publish.PublishContext:
    return publish.PublishContext(
        out=out,
        repo="o/r",
        base="b" * 40,
        app_slug="melodic-ai",
        workflow_url="https://run",
        results={"policy": "policy.yaml", "prNotes": []},
        base_branch="main",
        hooks=hooks,
    )


def sample_row() -> dict[str, Any]:
    return {
        "tool": "jq",
        "current": "1.8.1",
        "target": "1.8.2",
        "class": "third-party",
        "releaseUrl": "https://example.test/jq/1.8.2",
        "targetCooldown": 3,
        "verification": "verified",
        "edits": [{"path": ".jq.version", "old": "1.8.1", "new": "1.8.2"}],
    }


def sample_pin() -> dict[str, Any]:
    return {
        "name": "jq",
        "branch": "version-bump/jq",
        "targets": "jq=1.8.2",
        "paths": ["pins.yaml"],
    }


def publish_open_bump(
    number: int, sha: str, rows: list[dict[str, Any]], fake_run: Callable[..., str]
) -> tuple[dict[str, Any], list[list[str]]]:
    marker = "<!-- version-bump-targets: t -->"
    open_pr = {"number": number, "body": marker, "mergeable": "MERGEABLE"}
    yesterday = dt.datetime.now(dt.UTC) - dt.timedelta(days=1)
    hooks = publish.PublishHooks(
        own_prs=lambda *_: [open_pr],
        branch_tip=lambda *_: {"sha": sha, "date": yesterday.isoformat()},
    )
    done = subprocess.CompletedProcess([], 0, "", "")
    pin = {"branch": "b", "name": "n", "targets": "t"}
    with (
        mock.patch.object(runtime, "run", side_effect=fake_run),
        mock.patch.object(runtime, "run_raw", return_value=done) as run_raw,
    ):
        publish.publish_bump(pin, rows, publish_context(Path(), hooks))
    merges = [c.args[0] for c in run_raw.call_args_list]
    return pin, [args for args in merges if "--auto" in args]


def local_tree_reply(real_run: Any, out: Path) -> str:
    index = str(out / "bumps" / "jq" / "index")
    tree = real_run(["git", "write-tree"], env={"GIT_INDEX_FILE": index}).strip()
    return json.dumps({"sha": tree})


def make_publish_fake_run_raw(
    fresh_stamp: str, real_run_raw: Any, disarmed: Any
) -> Any:
    bot_tip_json = json.dumps(
        {
            "sha": "e" * 40,
            "author": {"login": "melodic-ai[bot]"},
            "commit": {
                "committer": {"email": "noreply@github.com", "date": fresh_stamp}
            },
        }
    )

    def fake_run_raw(args: list[str], **kwargs: Any) -> Any:
        if args[:2] == ["gh", "api"] and "branches/version-bump/jq" in args[2]:
            return mock.Mock(returncode=1, stdout="", stderr="gh: Not Found (HTTP 404)")
        if args[:2] == ["gh", "api"] and (
            "branches/version-bump/old" in args[2]
            or "branches/version-bump/broken" in args[2]
        ):
            return mock.Mock(returncode=0, stdout=bot_tip_json, stderr="")
        if args[:3] == ["gh", "pr", "merge"]:
            return disarmed
        return real_run_raw(args, **kwargs)

    return fake_run_raw


def listed_prs_reply(args: list[str]) -> str:
    if args[args.index("--head") + 1] != "version-bump/old":
        return "[]"
    bot = {"is_bot": True, "login": "app/melodic-ai"}
    return json.dumps([{"number": 8, "isCrossRepository": False, "author": bot}])


def make_publish_fake_run(
    out: Path, commit_sha: str, fresh_stamp: str, real_run: Any
) -> Any:
    static_gh_replies: dict[tuple[str, ...], str] = {
        ("gh", "api", "repos/o/r", "--jq", ".default_branch"): "main\n",
        ("gh", "api", "repos/o/r", "--jq", ".node_id"): "R_node\n",
        ("gh", "api", "graphql"): "{}",
        ("gh", "pr", "create"): "https://github.com/o/r/pull/21\n",
        ("gh", "pr", "close"): "",
        ("gh", "api", "repos/o/r/git/commits"): json.dumps(
            {
                "sha": commit_sha,
                "verification": {"verified": True},
                "committer": {"email": "noreply@github.com", "date": fresh_stamp},
            }
        ),
    }

    def fake_run(args: list[str], **kwargs: Any) -> str:
        if args[0] != "gh":
            return real_run(args, **kwargs)
        exact = static_gh_replies.get(tuple(args)) or static_gh_replies.get(
            tuple(args[:3])
        )
        if exact is not None:
            return exact
        if args[:2] == ["gh", "api"] and "/compare/main..." in args[2]:
            return "0\n"
        if args[:3] == ["gh", "pr", "list"]:
            return listed_prs_reply(args)
        if args[:3] == ["gh", "api", "repos/o/r/git/trees"]:
            return local_tree_reply(real_run, out)
        if "--paginate" in args:
            return ""
        raise AssertionError(f"unexpected gh run: {args}")

    return fake_run
