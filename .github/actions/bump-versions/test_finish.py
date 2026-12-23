"""run.sh finish: publish when an App token was minted, then always report."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASH = shutil.which("bash") or "/bin/bash"
ENGINE_SHIM = """#!/usr/bin/env bash
shift 2
printf '%s\\n' "$*" >>"$CALLS"
case "$1" in
  publish) exit "${PUBLISH_EXIT:-0}" ;;
  summary) exit "${SUMMARY_EXIT:-0}" ;;
esac
"""


@unittest.skipUnless(shutil.which("jq") and shutil.which("node"), "needs jq and node")
class FinishTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.out = self.root / "out"
        self.calls = self.root / "calls"
        self.output = self.root / "output"
        self.output.touch()
        shim = self.root / "bin" / "python3"
        shim.parent.mkdir()
        shim.write_text(ENGINE_SHIM, encoding="utf-8")
        shim.chmod(0o755)

    def write_results(self, *outcomes: str) -> None:
        self.out.mkdir()
        bumps = [{"name": f"b{i}", "outcome": o} for i, o in enumerate(outcomes)]
        (self.out / "results.json").write_text(
            json.dumps({"tools": [], "bumps": bumps}), encoding="utf-8"
        )

    def finish(
        self, token: str = "", slug: str | None = None, **env: str
    ) -> subprocess.CompletedProcess[str]:
        options = {"out": str(self.out), "app-slug": slug, "max-prs-per-run": 3}
        return subprocess.run(
            [BASH, str(HERE / "run.sh")],
            env={
                "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                "HOME": str(self.root),
                "GITHUB_ACTION_PATH": str(HERE),
                "GITHUB_OUTPUT": str(self.output),
                "CALLS": str(self.calls),
                "GH_TOKEN": token,
                "BUMP_COMMAND": "finish",
                "BUMP_OUT": ".work/version-bump",
                "OPTIONS_JSON": json.dumps(options),
                **env,
            },
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
        )

    def engine_calls(self) -> list[str]:
        if not self.calls.exists():
            return []
        return self.calls.read_text(encoding="utf-8").splitlines()

    def assert_results_uploaded(self) -> None:
        self.assertEqual(
            self.output.read_text(encoding="utf-8"),
            f"results={self.out}/results.json\n",
        )

    def test_publishes_then_reports_with_a_token(self) -> None:
        self.write_results("prepared")
        run = self.finish("app-token", "bot")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(
            self.engine_calls(),
            [
                f"publish --out {self.out} --app-slug bot --max-prs-per-run 3",
                f"summary --out {self.out}",
            ],
        )
        self.assert_results_uploaded()

    def test_only_reports_when_nothing_was_prepared(self) -> None:
        self.write_results("dry-run", "failed")
        run = self.finish()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.engine_calls(), [f"summary --out {self.out}"])
        self.assert_results_uploaded()

    def test_still_reports_when_publish_fails(self) -> None:
        self.write_results("prepared")
        run = self.finish("app-token", "bot", PUBLISH_EXIT="3")
        self.assertEqual(run.returncode, 3)
        self.assertEqual(len(self.engine_calls()), 2)
        self.assert_results_uploaded()

    def test_a_failing_summary_fails_the_step_and_keeps_the_results(self) -> None:
        self.write_results("failed")
        self.assertEqual(self.finish(SUMMARY_EXIT="1").returncode, 1)
        self.assert_results_uploaded()

    def test_fails_when_bumps_wait_but_no_app_token_was_minted(self) -> None:
        for outcome in ("prepared", "stale-pr"):
            with self.subTest(outcome=outcome):
                self.write_results(outcome)
                run = self.finish()
                self.assertEqual(run.returncode, 1)
                self.assertIn("1 bump(s) wait to be published", run.stderr)
                self.assertEqual(self.engine_calls(), [f"summary --out {self.out}"])
                shutil.rmtree(self.out)
                self.calls.unlink()

    def test_the_job_token_alone_never_publishes(self) -> None:
        self.write_results("dry-run")
        self.assertEqual(self.finish("job-token").returncode, 0)
        self.assertEqual(self.engine_calls(), [f"summary --out {self.out}"])

    def test_the_upload_keeps_the_results_for_30_days(self) -> None:
        action = (HERE / "action.yml").read_text(encoding="utf-8")
        upload = action.partition("uses: actions/upload-artifact@")[2]
        self.assertIn("\n        retention-days: 30\n", upload)

    def test_fails_without_results(self) -> None:
        run = self.finish()
        self.assertEqual(run.returncode, 1)
        self.assertIn("did not write", run.stderr)
        self.assertEqual(self.engine_calls(), [])
        self.assertEqual(self.output.read_text(encoding="utf-8"), "")


if __name__ == "__main__":
    unittest.main()
