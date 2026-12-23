from __future__ import annotations

import argparse
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

import pins
import policy as policy_mod
import prepare
import test_bump


def _tool(
    name: str,
    *,
    source_type: str = "github-release",
    trust_tier: str = "ecosystem",
    ecosystem: str | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "class": "third-party",
        "trustTier": trust_tier,
        "file": f".github/pins/{name}.txt",
        "source": {"type": source_type, "repo": f"example/{name}"},
    }
    if ecosystem is not None:
        entry["ecosystem"] = ecosystem
    return entry


def _fake_resolver(specs: dict[str, dict[str, Any]]) -> Any:
    def resolve(
        row: dict[str, Any],
        tool: dict[str, Any],
        _work: Path,
        _ctx: Any,
    ) -> list[pins.PinEdit] | None:
        spec = specs[row["tool"]]
        row["current"] = spec.get("current", "1.0.0")
        row["target"] = spec.get("target", "1.0.1")
        row["sourceType"] = tool["source"]["type"]
        row["trustTier"] = spec.get("trustTier", tool.get("trustTier", "ecosystem"))
        row["cryptoVerified"] = spec.get("cryptoVerified", True)
        if spec.get("manifestChanges"):
            row["manifestChanges"] = spec["manifestChanges"]
        if spec.get("securityBypass"):
            row["securityBypass"] = spec["securityBypass"]
        row["outcome"] = "resolved"
        return [
            pins.PinEdit(
                pins.RegexPin(Path(tool["file"]), r"(.+)"),
                row["current"],
                row["target"],
            )
        ]

    return resolve


class BatchModeTests(unittest.TestCase):
    def test_parse_batch_mode(self) -> None:
        self.assertEqual(policy_mod.parse_batch_mode(None), "")
        self.assertEqual(policy_mod.parse_batch_mode(False), "")
        self.assertEqual(policy_mod.parse_batch_mode("false"), "")
        self.assertEqual(policy_mod.parse_batch_mode(True), "repo")
        self.assertEqual(policy_mod.parse_batch_mode("true"), "repo")
        self.assertEqual(policy_mod.parse_batch_mode("repo"), "repo")
        self.assertEqual(policy_mod.parse_batch_mode("ecosystem"), "ecosystem")
        with self.assertRaises(SystemExit):
            policy_mod.parse_batch_mode("invalid")

    def test_batch_repo_mode_groups_safe_bumps_and_isolates_adr0002_holds(self) -> None:
        tools = {
            "ruff": _tool("ruff", source_type="github-release"),
            "shfmt": _tool("shfmt", source_type="github-release"),
            "installer-changed": _tool("installer-changed"),
            "unverified-tool": _tool("unverified-tool"),
            "major-tool": _tool("major-tool"),
            "community-tool": _tool("community-tool", trust_tier="community"),
            "cve-tool": _tool("cve-tool"),
        }
        specs = {
            "ruff": {"current": "0.14.0", "target": "0.14.1"},
            "shfmt": {"current": "3.14.0", "target": "3.14.1"},
            "installer-changed": {
                "current": "1.0.0",
                "target": "1.0.1",
                "manifestChanges": [
                    {"field": "installerUrl", "old": "https://a", "new": "https://b"}
                ],
            },
            "unverified-tool": {
                "current": "2.0.0",
                "target": "2.0.1",
                "cryptoVerified": False,
            },
            "major-tool": {"current": "1.2.0", "target": "2.0.0"},
            "community-tool": {
                "current": "1.0.0",
                "target": "1.1.0",
                "trustTier": "community",
            },
            "cve-tool": {
                "current": "1.0.0",
                "target": "1.0.2",
                "securityBypass": ["GHSA-1111-2222-3333"],
            },
        }
        policy = {"batch": True, "tools": tools}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            args = argparse.Namespace(
                policy="policy.yaml",
                out=str(out),
                only="",
                dry_run=True,
                batch="",
                now=test_bump.NOW.isoformat(),
            )
            rc = prepare.run_prepare(
                args,
                load_policy_fn=lambda _p: policy,
                hooks=prepare.PrepareHooks(
                    resolve_tool=_fake_resolver(specs),
                    bot_prs=lambda _branch: [],
                ),
            )
            self.assertEqual(rc, 0)
            results = json.loads((out / "results.json").read_text(encoding="utf-8"))

        bumps = {b["name"]: b for b in results["bumps"]}
        self.assertIn("batch", bumps)
        self.assertEqual(bumps["batch"]["branch"], "version-bump/batch")
        self.assertEqual(bumps["batch"]["targets"], "ruff=0.14.1,shfmt=3.14.1")

        expected_splits = {
            "installer-changed": "changed-manifest",
            "unverified-tool": "unverified-checksum",
            "major-tool": "major",
            "community-tool": "community-review",
            "cve-tool": "security-fix",
        }
        for name, reason in expected_splits.items():
            self.assertIn(name, bumps)
            self.assertEqual(bumps[name]["branch"], f"version-bump/{name}")
            self.assertEqual(bumps[name]["split"], reason)

    def test_batch_ecosystem_mode_groups_per_ecosystem(self) -> None:
        tools = {
            "ruff": _tool("ruff", source_type="pypi"),
            "ty": _tool("ty", source_type="pypi"),
            "biome": _tool("biome", source_type="npm"),
        }
        specs = {
            "ruff": {"current": "0.14.0", "target": "0.14.1"},
            "ty": {"current": "0.1.0", "target": "0.1.1"},
            "biome": {"current": "2.6.0", "target": "2.6.1"},
        }
        policy = {"tools": tools}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            args = argparse.Namespace(
                policy="policy.yaml",
                out=str(out),
                only="",
                dry_run=True,
                batch="ecosystem",
                now=test_bump.NOW.isoformat(),
            )
            rc = prepare.run_prepare(
                args,
                load_policy_fn=lambda _p: policy,
                hooks=prepare.PrepareHooks(
                    resolve_tool=_fake_resolver(specs),
                    bot_prs=lambda _branch: [],
                ),
            )
            self.assertEqual(rc, 0)
            results = json.loads((out / "results.json").read_text(encoding="utf-8"))

        bumps = {b["name"]: b for b in results["bumps"]}
        self.assertEqual(set(bumps), {"batch-pypi", "batch-npm"})
        self.assertEqual(bumps["batch-pypi"]["branch"], "version-bump/batch-pypi")
        self.assertEqual(bumps["batch-pypi"]["targets"], "ruff=0.14.1,ty=0.1.1")
        self.assertEqual(bumps["batch-npm"]["branch"], "version-bump/batch-npm")
        self.assertEqual(bumps["batch-npm"]["targets"], "biome=2.6.1")

    def test_only_flag_preserves_single_tool_workflow_dispatch_under_batch_mode(
        self,
    ) -> None:
        tools = {
            "ruff": _tool("ruff", source_type="pypi"),
            "shfmt": _tool("shfmt", source_type="github-release"),
        }
        specs = {"ruff": {"current": "0.14.0", "target": "0.14.1"}}
        policy = {"batch": True, "tools": tools}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            args = argparse.Namespace(
                policy="policy.yaml",
                out=str(out),
                only="ruff",
                dry_run=True,
                batch="true",
                now=test_bump.NOW.isoformat(),
            )
            rc = prepare.run_prepare(
                args,
                load_policy_fn=lambda _p: policy,
                hooks=prepare.PrepareHooks(
                    resolve_tool=_fake_resolver(specs),
                    bot_prs=lambda _branch: [],
                ),
            )
            self.assertEqual(rc, 0)
            results = json.loads((out / "results.json").read_text(encoding="utf-8"))

        bumps = {b["name"]: b for b in results["bumps"]}
        self.assertEqual(set(bumps), {"ruff"})
        self.assertEqual(bumps["ruff"]["branch"], "version-bump/ruff")
        self.assertEqual(bumps["ruff"]["targets"], "ruff=0.14.1")

    def test_batch_mode_isolates_risky_mirrored_releases_together(self) -> None:
        tools = {
            "lychee-ci": {
                **_tool("lychee-ci"),
                "group": "lychee",
                "source": {"type": "github-release", "repo": "lycheeverse/lychee"},
            },
            "lychee-conv": {
                **_tool("lychee-conv"),
                "group": "lychee",
                "source": {"type": "github-release", "repo": "lycheeverse/lychee"},
            },
            "shfmt": _tool("shfmt"),
        }
        specs = {
            "lychee-ci": {"current": "0.15.0", "target": "0.16.0"},
            "lychee-conv": {"current": "0.15.0", "target": "0.16.0"},
            "shfmt": {"current": "3.14.0", "target": "3.14.1"},
        }
        policy = {"batch": True, "tools": tools}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            args = argparse.Namespace(
                policy="policy.yaml",
                out=str(out),
                only="",
                dry_run=True,
                batch="",
                now=test_bump.NOW.isoformat(),
            )
            rc = prepare.run_prepare(
                args,
                load_policy_fn=lambda _p: policy,
                hooks=prepare.PrepareHooks(
                    resolve_tool=_fake_resolver(specs),
                    bot_prs=lambda _branch: [],
                ),
            )
            self.assertEqual(rc, 0)
            results = json.loads((out / "results.json").read_text(encoding="utf-8"))

        bumps = {b["name"]: b for b in results["bumps"]}
        self.assertEqual(set(bumps), {"batch", "lychee"})
        self.assertEqual(bumps["batch"]["targets"], "shfmt=3.14.1")
        self.assertEqual(bumps["lychee"]["branch"], "version-bump/lychee")
        self.assertEqual(bumps["lychee"]["split"], "major")
        self.assertEqual(
            bumps["lychee"]["targets"], "lychee-ci=0.16.0,lychee-conv=0.16.0"
        )

    def test_batch_mode_marks_replaced_group_prs_stale(self) -> None:
        tools = {
            "lychee-ci": {
                **_tool("lychee-ci"),
                "group": "lychee",
                "source": {"type": "github-release", "repo": "lycheeverse/lychee"},
            },
            "lychee-conv": {
                **_tool("lychee-conv"),
                "group": "lychee",
                "source": {"type": "github-release", "repo": "lycheeverse/lychee"},
            },
            "python-ci": {
                **_tool("python-ci"),
                "group": "python",
                "source": {
                    "type": "github-release",
                    "repo": "astral-sh/python-build-standalone",
                },
            },
        }
        specs = {
            "lychee-ci": {"current": "0.15.0", "target": "0.15.1"},
            "lychee-conv": {"current": "0.15.0", "target": "0.15.1"},
            "python-ci": {"current": "3.13.0", "target": "3.13.1"},
        }
        stale_prs = {
            "version-bump/lychee": [{"number": 41}],
            "version-bump/python": [{"number": 42}],
        }
        policy = {"batch": True, "tools": tools}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            args = argparse.Namespace(
                policy="policy.yaml",
                out=str(out),
                only="",
                dry_run=True,
                batch="",
                now=test_bump.NOW.isoformat(),
            )
            rc = prepare.run_prepare(
                args,
                load_policy_fn=lambda _p: policy,
                hooks=prepare.PrepareHooks(
                    resolve_tool=_fake_resolver(specs),
                    bot_prs=lambda branch: stale_prs.get(branch, []),
                ),
            )
            self.assertEqual(rc, 0)
            results = json.loads((out / "results.json").read_text(encoding="utf-8"))

        bumps = {b["name"]: b for b in results["bumps"]}
        self.assertEqual(set(bumps), {"batch", "lychee", "python"})
        self.assertEqual(
            bumps["batch"]["targets"],
            "lychee-ci=0.15.1,lychee-conv=0.15.1,python-ci=3.13.1",
        )
        self.assertEqual(bumps["lychee"]["stalePr"], 41)
        self.assertEqual(bumps["python"]["stalePr"], 42)


if __name__ == "__main__":
    unittest.main()
