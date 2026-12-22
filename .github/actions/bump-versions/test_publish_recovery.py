"""Unit tests for restricted-branch recovery and PR throttling in version-bump publish."""

from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import publish
import runtime
from test_bump import NOW


def _sample_row() -> dict[str, Any]:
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


def _sample_pin() -> dict[str, Any]:
    return {
        "name": "jq",
        "branch": "version-bump/jq",
        "targets": "jq=1.8.2",
        "paths": ["pins.yaml"],
    }


def _make_context(out: Path, hooks: publish.PublishHooks) -> publish.PublishContext:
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


class PublishRecoveryAndThrottleTest(unittest.TestCase):
    def test_publish_bump_recreates_branch_when_repo_restricts_branch_updates(
        self,
    ) -> None:
        old_tip = {"sha": "e" * 40, "date": NOW.isoformat()}
        commit = {"sha": "c" * 40, "date": NOW.isoformat()}
        existing = {
            "number": 17,
            "body": "<!-- version-bump-targets: jq=1.8.1 -->",
            "mergeable": "MERGEABLE",
        }
        events: list[str] = []

        def flaky_update(_repo: str, _branch: str, before: str, after: str) -> None:
            events.append(f"update:{before[:8]}->{after[:8]}")
            if before != "0" * 40:
                raise runtime.BumpError(
                    "GraphQL: Repository rule violations found (HTTP 422)"
                )

        def fake_delete(repo: str, branch: str, before: str) -> None:
            events.append(f"delete:{repo}:{branch}:{before[:8]}")

        with tempfile.TemporaryDirectory() as tmp:
            pin = _sample_pin()
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [existing],
                branch_tip=lambda *_: old_tip,
                signed_commit=lambda *_: commit,
                update_ref=flaky_update,
                delete_ref=fake_delete,
                branch_restricts_updates=lambda *_: True,
                arm_auto_merge=lambda *_: events.append("arm"),
            )
            ctx = _make_context(Path(tmp), hooks)
            with (
                mock.patch.object(
                    publish.github_pr,
                    "disarm_auto_merge",
                    side_effect=lambda *_: events.append("disarm"),
                ),
                mock.patch.object(
                    runtime,
                    "run_raw",
                    return_value=mock.Mock(returncode=0, stdout="CLOSED\n", stderr=""),
                ),
                mock.patch.object(
                    runtime,
                    "run",
                    return_value="https://github.com/o/r/pull/99\n",
                ) as run,
            ):
                publish.publish_bump(pin, [_sample_row()], ctx)

        self.assertEqual(
            events,
            [
                "disarm",
                f"update:{'e' * 8}->{'c' * 8}",
                f"delete:o/r:version-bump/jq:{'e' * 8}",
                f"update:{'0' * 8}->{'c' * 8}",
                "arm",
            ],
        )
        self.assertEqual(pin["outcome"], "pr-opened")
        self.assertEqual(pin["pr"], 99)
        self.assertEqual(pin["replacedPr"], 17)
        self.assertEqual(run.call_args.args[0][:3], ["gh", "pr", "create"])

    def test_publish_bump_does_not_delete_branch_on_unrelated_update_error(
        self,
    ) -> None:
        delete_mock = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [],
                branch_tip=lambda *_: {"sha": "e" * 40, "date": NOW.isoformat()},
                signed_commit=lambda *_: {"sha": "c" * 40, "date": NOW.isoformat()},
                update_ref=mock.Mock(
                    side_effect=runtime.BumpError("transient HTTP 500")
                ),
                delete_ref=delete_mock,
                branch_restricts_updates=lambda *_: True,
            )
            ctx = _make_context(Path(tmp), hooks)
            with self.assertRaisesRegex(runtime.BumpError, "transient HTTP 500"):
                publish.publish_bump(_sample_pin(), [_sample_row()], ctx)
        delete_mock.assert_not_called()

    def test_publish_bump_refuses_delete_on_stale_head_error_even_when_restricted(
        self,
    ) -> None:
        delete_mock = mock.Mock()
        stale_error = f"GraphQL: is at {'f' * 40}, but expected {'e' * 40}"
        with tempfile.TemporaryDirectory() as tmp:
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [],
                branch_tip=lambda *_: {"sha": "e" * 40, "date": NOW.isoformat()},
                signed_commit=lambda *_: {"sha": "c" * 40, "date": NOW.isoformat()},
                update_ref=mock.Mock(side_effect=runtime.BumpError(stale_error)),
                delete_ref=delete_mock,
                branch_restricts_updates=lambda *_: True,
            )
            ctx = _make_context(Path(tmp), hooks)
            with self.assertRaisesRegex(runtime.BumpError, "but expected"):
                publish.publish_bump(_sample_pin(), [_sample_row()], ctx)
        delete_mock.assert_not_called()

    def test_publish_bump_refuses_delete_when_branch_moves_before_recovery(
        self,
    ) -> None:
        tips = iter(
            [
                {"sha": "e" * 40, "date": NOW.isoformat()},
                {"sha": "f" * 40, "date": NOW.isoformat()},
            ]
        )
        delete_mock = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            hooks = publish.PublishHooks(
                own_prs=lambda *_: [],
                branch_tip=lambda *_: next(tips),
                signed_commit=lambda *_: {"sha": "c" * 40, "date": NOW.isoformat()},
                update_ref=mock.Mock(
                    side_effect=runtime.BumpError(
                        "GraphQL: Repository rule violations found (HTTP 422)"
                    )
                ),
                delete_ref=delete_mock,
                branch_restricts_updates=lambda *_: True,
            )
            ctx = _make_context(Path(tmp), hooks)
            with self.assertRaisesRegex(runtime.BumpError, "moved from"):
                publish.publish_bump(_sample_pin(), [_sample_row()], ctx)
        delete_mock.assert_not_called()

    def test_delete_ref_uses_atomic_cas_update_refs_with_zero_after_oid(self) -> None:
        refs: dict[str, str] = {"refs/heads/version-bump/jq": "e" * 40}

        def fake_run(argv: list[str]) -> str:
            if argv[:3] == ["gh", "api", "repos/o/r"]:
                return "R_kgDO12345\n"
            fields: dict[str, str] = {}
            for i, arg in enumerate(argv):
                if arg == "-f" and i + 1 < len(argv) and "=" in argv[i + 1]:
                    key, val = argv[i + 1].split("=", 1)
                    fields[key] = val
            self.assertIn("updateRefs", fields["query"])
            self.assertEqual(fields["repo"], "R_kgDO12345")
            ref_name = fields["name"]
            if refs.get(ref_name) != fields["before"]:
                raise runtime.BumpError(
                    f"is at {refs.get(ref_name)}, but expected {fields['before']}"
                )
            if fields["after"] == "0" * 40:
                refs.pop(ref_name, None)
            else:
                refs[ref_name] = fields["after"]
            return '{"data":{"updateRefs":{"clientMutationId":null}}}\n'

        with mock.patch.object(runtime, "run", side_effect=fake_run):
            with self.assertRaisesRegex(runtime.BumpError, "but expected"):
                publish.delete_ref("o/r", "version-bump/jq", "f" * 40)
            self.assertEqual(refs.get("refs/heads/version-bump/jq"), "e" * 40)

            publish.delete_ref("o/r", "version-bump/jq", "e" * 40)
            self.assertNotIn("refs/heads/version-bump/jq", refs)

    def test_run_publish_enforces_max_prs_per_run_and_pr_delay_seconds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            results_doc = {
                "policy": "policy.yaml",
                "prNotes": [],
                "tools": [
                    {"tool": "a", "bump": "a", "outcome": "prepared"},
                    {"tool": "b", "bump": "b", "outcome": "prepared"},
                    {"tool": "c", "bump": "c", "outcome": "prepared"},
                    {"tool": "d", "bump": "d", "outcome": "prepared"},
                ],
                "bumps": [
                    {"name": "a", "branch": "version-bump/a", "outcome": "prepared"},
                    {"name": "b", "branch": "version-bump/b", "outcome": "prepared"},
                    {"name": "c", "branch": "version-bump/c", "outcome": "prepared"},
                    {"name": "d", "branch": "version-bump/d", "outcome": "prepared"},
                ],
            }
            (out / "results.json").write_text(json.dumps(results_doc), encoding="utf-8")
            slept: list[float] = []
            outcomes = {
                "a": ("pr-opened", 101),
                "b": ("already-open", 102),
                "c": ("pr-updated", 103),
                "d": ("pr-opened", 104),
            }

            def fake_publish(
                bump_doc: dict[str, Any], _rows: list[dict[str, Any]], _pub: Any
            ) -> None:
                outcome, pr_num = outcomes[bump_doc["name"]]
                bump_doc["outcome"], bump_doc["pr"] = outcome, pr_num

            args = mock.Mock(
                out=str(out),
                app_slug="melodic-ai",
                max_prs_per_run=2,
                pr_delay_seconds=5.0,
            )
            with (
                mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "o/r"}),
                mock.patch.object(runtime, "run", return_value="a" * 40),
                mock.patch.object(
                    publish, "checked_out_default_branch", return_value="main"
                ),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                code = publish.run_publish(
                    args,
                    hooks=publish.PublishHooks(sleep=slept.append),
                    publish_fn=fake_publish,
                )

            self.assertEqual(code, 0)
            saved = json.loads((out / "results.json").read_text(encoding="utf-8"))
            by_name = {b["name"]: b for b in saved["bumps"]}
            self.assertEqual(by_name["a"]["outcome"], "pr-opened")
            self.assertEqual(by_name["b"]["outcome"], "already-open")
            self.assertEqual(by_name["c"]["outcome"], "pr-updated")
            self.assertEqual(by_name["d"]["outcome"], "rate-capped")
            self.assertIn("max-prs-per-run=2", by_name["d"]["detail"])
            self.assertEqual(slept, [5.0])
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(publish.github_pr.emit_summary(out), 0)


if __name__ == "__main__":
    unittest.main()
