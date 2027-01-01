from __future__ import annotations

import contextlib
import io
import json
import unittest
from typing import Any

import github_pr
import runtime
from test_helpers import publish_open_bump


def review_result(outcome: str, **more: Any) -> str:
    return json.dumps({"outcome": outcome, "releaseOffered": False, **more}) + "\n"


class ReviewPullRequestVerdictGateTest(unittest.TestCase):
    def test_review_result_arms_only_when_reviewed_in_full(self) -> None:
        sha = "c" * 40
        cases = {
            "pass of code and security": (review_result("pass", coverage="full"), True),
            "pass of a part": (review_result("pass", coverage="part"), False),
            "pass without AI": (review_result("pass", coverage="none"), False),
            "fail": (review_result("fail"), False),
            "hold": (review_result("hold"), False),
            "refused review": (review_result("waiting"), False),
            "no review": ("null\n", False),
            "unreadable statuses": (runtime.BumpError("HTTP 403"), False),
        }
        rows = [{"tool": "x", "current": "1.0.0", "target": "1.0.1"}]
        for name, (answer, arms) in cases.items():

            def fake_run(
                args: list[str], *, _answer: str | Exception = answer, **_: Any
            ) -> str:
                if args[0] != "node":
                    return ""
                self.assertEqual(args[1:], [str(github_pr.REVIEW_RESULT), "o/r", sha])
                if isinstance(_answer, Exception):
                    raise _answer
                return _answer

            with (
                self.subTest(name),
                contextlib.redirect_stdout(io.StringIO()) as log,
            ):
                pin, armed = publish_open_bump(11, sha, rows, fake_run)
                merge = [
                    *["gh", "pr", "merge", "11", "-R", "o/r"],
                    *["--auto", "--squash", "--match-head-commit", sha],
                ]
                waiting = "claude-review and claude-security-review"
                self.assertEqual(armed, [merge] if arms else [])
                self.assertEqual(pin["autoMerge"], arms)
                self.assertEqual(
                    pin.get("detail"),
                    None if arms else f"waits for {waiting} on {sha[:12]}",
                )
                self.assertEqual(
                    "HTTP 403" in log.getvalue(), name == "unreadable statuses"
                )

    def test_the_shared_reader_exists(self) -> None:
        self.assertTrue(github_pr.REVIEW_RESULT.is_file())


if __name__ == "__main__":
    unittest.main()
