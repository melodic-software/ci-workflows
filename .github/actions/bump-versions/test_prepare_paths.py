from __future__ import annotations

import datetime as dt
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

import pins
import prepare
import runtime
from test_bump import init_temp_git_repo

NAMES = ("plain.txt", "with space.txt", "\u540d.txt", 'quote"d.txt')


@unittest.skipUnless(shutil.which("git"), "needs git")
class ChangedPathsTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        init_temp_git_repo(self.repo, dict.fromkeys(NAMES, b"version=1.0.0\n"))
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.repo)

    def ready(self) -> list[prepare.Ready]:
        row: dict[str, Any] = {"tool": "t", "target": "1.1.0"}
        edits = [
            pins.pin_for({"regex": r"^version=([0-9.]+)$"}, name).plan("1.1.0")
            for name in NAMES
        ]
        return [(row, {}, edits)]

    def context(self, policy: dict[str, Any]) -> prepare.PrepareContext:
        return prepare.PrepareContext(policy, dt.datetime.now(dt.UTC), self.root)

    def test_a_clean_tree_has_no_changed_paths(self) -> None:
        self.assertEqual(prepare.changed_paths(), [])

    def test_every_file_name_is_captured_and_restored(self) -> None:
        bump: dict[str, Any] = {"name": "t"}
        prepare.apply_bump(bump, self.ready(), self.context({}))
        self.assertEqual(sorted(bump["paths"]), sorted(NAMES))
        files = self.root / "bumps" / "t" / "files"
        self.assertEqual(
            [(files / str(i)).read_bytes() for i in range(len(NAMES))],
            [b"version=1.1.0\n"] * len(NAMES),
        )
        self.assertEqual(runtime.run(["git", "status", "--porcelain"]), "")

    def test_a_failed_hook_leaves_the_tree_clean(self) -> None:
        failing = {
            "afterBump": [[sys.executable, "-c", "raise SystemExit(1)"]],
            "cooldownDays": {"patch": 1},
        }
        with self.assertRaises(runtime.BumpError):
            prepare.apply_bump({"name": "t"}, self.ready(), self.context(failing))
        self.assertEqual(runtime.run(["git", "status", "--porcelain"]), "")


if __name__ == "__main__":
    unittest.main()
