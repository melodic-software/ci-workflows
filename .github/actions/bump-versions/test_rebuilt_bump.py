from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import github_pr
import publish
import runtime

SHA, OLD_SHA = "c" * 40, "d" * 40


class RebuiltBumpTest(unittest.TestCase):
    def rebuild(self, disarm: subprocess.CompletedProcess[str]) -> list[str]:
        steps: list[str] = []

        def run_raw(_args: list[str]) -> subprocess.CompletedProcess[str]:
            if disarm.returncode == 0:
                steps.append("disarm")
            return disarm

        def run(args: list[str]) -> str:
            if "edit" in args:
                raise runtime.BumpError("stop after the move")
            return "true"

        old = {"number": 11, "body": "", "mergeable": "MERGEABLE"}
        hooks = publish.PublishHooks(
            own_prs=lambda *_: [old],
            branch_tip=lambda *_: {"sha": OLD_SHA, "date": ""},
            signed_commit=lambda *_: {"sha": SHA, "date": ""},
            update_ref=lambda *_: steps.append("move"),
        )
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(runtime, "run", side_effect=run),
            mock.patch.object(runtime, "run_raw", side_effect=run_raw),
            mock.patch.object(github_pr, "pr_body", return_value=""),
            self.assertRaises(runtime.BumpError),
        ):
            pub = publish.PublishContext(
                out=Path(tmp),
                repo="o/r",
                base=OLD_SHA,
                app_slug="app",
                workflow_url="",
                results={"policy": "", "prNotes": []},
                base_branch="main",
                hooks=hooks,
            )
            publish.publish_bump({"branch": "b", "name": "n", "targets": "t"}, [], pub)
        return steps

    def test_disarms_before_the_branch_moves(self) -> None:
        disarmed = subprocess.CompletedProcess([], 0, "", "")
        self.assertEqual(self.rebuild(disarmed), ["disarm", "move"])

    def test_leaves_the_branch_alone_while_still_armed(self) -> None:
        still_armed = subprocess.CompletedProcess([], 1, "", "try again")
        self.assertEqual(self.rebuild(still_armed), [])


if __name__ == "__main__":
    unittest.main()
