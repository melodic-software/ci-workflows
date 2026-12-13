"""Unit tests for the security-advisory cooldown bypass (advisories.py)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import advisories
import pins
import runtime
import sources
from test_bump import NOW, POLICY, THIRD, Response, bump, release

GH = "github.com/cli/cli/v2"
GH_TOOL = {
    **THIRD,
    "source": {"type": "github-release", "repo": "cli/cli", "tagPrefix": "v"},
    "advisoryPackage": GH,
}


def advisory(
    ghsa: str, vulnerable: str | None, patched: str | None, package: str = GH
) -> dict[str, Any]:
    """One repository advisory as the security-advisories endpoint lists it."""
    return {
        "ghsa_id": ghsa,
        "withdrawn_at": None,
        "vulnerabilities": [
            {
                "package": {"ecosystem": "go", "name": package},
                "vulnerable_version_range": vulnerable,
                "patched_versions": patched,
            }
        ],
    }


GH_ADVISORIES = [
    advisory("GHSA-mjfw-qpmw-c8p9", "<= v2.105.0", "v2.106.0"),
    advisory("GHSA-q2rq-2r2v-2jm5", ">= v2.90.0, <= v2.105.0", "v2.106.0"),
    advisory("GHSA-mrhx-xw2w-4289", ">= v2.10.0", "v2.106.0"),
    advisory("GHSA-wjmr-j3rp-mh2g", ">= v2.51.0, <= v2.101.0", "v2.102.0"),
]
"""cli/cli repository advisories as its security-advisories endpoint lists them: two fixed in
2.106.0, one whose range covers every later release, one fixed before the pin."""
GH_FIXED_IN_2_106 = ("GHSA-mjfw-qpmw-c8p9", "GHSA-q2rq-2r2v-2jm5")
GH_RELEASES = [release("2.107.0", 0), release("2.106.1", 0.5), release("2.106.0", 1)]


def select(
    releases: list[sources.Release],
    current: str,
    found: list[dict[str, Any]],
    package: str = GH,
) -> Any:
    held = bump.select(releases, current, POLICY, THIRD, NOW)
    return bump.policy_mod.security_fix(held, current, found, package)


class AdvisoryBypassTest(unittest.TestCase):
    """The oldest release fixing the advisories that affect the pin skips the cooldown."""

    def test_a_range_holds_the_versions_its_constraints_name(self) -> None:
        def affects(text: str | None, version: tuple[int, ...]) -> bool:
            return advisories.affects(advisory("GHSA-x", text, None), version, GH)

        both = ">= v2.90.0, <= v2.105.0"
        self.assertTrue(affects(both, (2, 105, 0)))
        self.assertTrue(affects(both, (2, 90)))
        self.assertFalse(affects(both, (2, 106, 0)))
        self.assertFalse(affects(both, (2, 89, 9)))
        self.assertTrue(affects("<= 7.7.1", (7, 7, 1, 0)), "winget's 7.7.1.0 is 7.7.1")
        self.assertFalse(affects("< 7.7.1", (7, 7, 1, 0)))
        self.assertFalse(affects("< lychee-v0.24.0", (0, 1, 0)), "an unparsed range covers nothing")
        self.assertFalse(affects(None, (0, 1, 0)))

    def test_the_oldest_release_fixing_the_pins_advisories_skips_the_cooldown(self) -> None:
        self.assertIsNone(bump.select(GH_RELEASES, "2.105.0", POLICY, THIRD, NOW).chosen)
        sel = select(GH_RELEASES, "2.105.0", GH_ADVISORIES)
        self.assertEqual(sel.chosen.version, "2.106.0", "the minimum fixed version")
        self.assertEqual(sel.bypass, GH_FIXED_IN_2_106)
        self.assertEqual(sel.latest.version, "2.107.0")

    def test_an_advisory_fixed_later_moves_the_bypass_to_that_release(self) -> None:
        later = advisory("GHSA-late", "< 2.106.1", "2.106.1")
        sel = select(GH_RELEASES, "2.105.0", [*GH_ADVISORIES, later])
        self.assertEqual(sel.chosen.version, "2.106.1")
        self.assertEqual(sel.bypass, ("GHSA-late", *GH_FIXED_IN_2_106))

    def test_an_advisory_naming_another_package_of_the_repository_never_applies(self) -> None:
        other = [advisory("GHSA-b", "< 2.107.0", "2.107.0", package="package-b")]
        self.assertIsNone(select(GH_RELEASES, "2.105.0", other).chosen)
        self.assertIsNone(select(GH_RELEASES, "2.105.0", GH_ADVISORIES, "github.com/cli/cli").chosen)
        sel = select(GH_RELEASES, "2.105.0", other, "package-b")
        self.assertEqual(sel.bypass, ("GHSA-b",))

    def test_the_patched_version_must_be_at_or_below_the_release(self) -> None:
        later = [advisory("GHSA-p", "<= 2.105.0", "v2.107.0")]
        sel = select(GH_RELEASES, "2.105.0", later)
        self.assertEqual(sel.chosen.version, "2.107.0", "2.106.0 is outside the range, not patched")
        self.assertEqual(sel.bypass, ("GHSA-p",))
        for patched in (None, "", "2.106.0-rc1", "next"):
            with self.subTest(patched=patched):
                unpatched = [advisory("GHSA-n", "<= 2.105.0", patched)]
                self.assertIsNone(select(GH_RELEASES, "2.105.0", unpatched).chosen)

    def test_a_release_exposed_to_an_advisory_the_pin_is_not_never_skips(self) -> None:
        regression = advisory("GHSA-reg", ">= 2.106.0, < 2.106.1", "2.106.1")
        sel = select(GH_RELEASES, "2.105.0", [*GH_ADVISORIES, regression])
        self.assertEqual(sel.chosen.version, "2.106.1", "2.106.0 brings GHSA-reg")
        self.assertEqual(sel.bypass, GH_FIXED_IN_2_106)
        unfixed = advisory("GHSA-open", ">= 2.106.0", None)
        self.assertIsNone(select(GH_RELEASES, "2.105.0", [*GH_ADVISORIES, unfixed]).chosen)

    def test_a_security_fix_leaves_its_group_so_no_other_wait_holds_it(self) -> None:
        tools = {n: {"class": "third-party", "file": "f"} for n in ("gh", "tag")}

        def resolve(row: dict[str, Any], *_: Any, **__: Any) -> list[pins.PinEdit]:
            fix = row["tool"] == "gh"
            row["current"], row["target"] = ("2.105.0", "2.106.0") if fix else ("1.2.0", "1.3.0")
            row["sourceType"], row["targetCooldown"] = "github-tag", 0 if fix else 7
            if fix:
                row["securityBypass"] = list(GH_FIXED_IN_2_106)
            pin = pins.YqLinePin(Path("f"), row["tool"])
            return [pins.PinEdit(pin, row["current"], row["target"], 1)]

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "resolve_tool", side_effect=resolve),
            mock.patch.object(bump, "bot_prs", return_value=[]),
        ):
            bumps, rows = bump.prepare_bump(
                "g", ["gh", "tag"], tools, {"tools": tools}, NOW, Path(tmp), True, ()
            )
        own = next(b for b in bumps if b["name"] == "gh")
        self.assertEqual(own["split"], "security-fix")
        self.assertEqual({r["tool"]: r["bump"] for r in rows}, {"gh": "gh", "tag": "g"})
        self.assertEqual(bump.tag_cooldown([r for r in rows if r["bump"] == "gh"]), 0)

    def test_no_bypass_once_aged_withdrawn_or_with_the_pin_unaffected(self) -> None:
        aged = [release("2.107.0", 5), release("2.106.0", 6)]
        sel = select(aged, "2.105.0", GH_ADVISORIES)
        self.assertEqual(sel.chosen.version, "2.107.0")
        self.assertEqual(sel.bypass, ())
        withdrawn = [{**a, "withdrawn_at": "2026-12-01T00:00:00Z"} for a in GH_ADVISORIES]
        self.assertIsNone(select(GH_RELEASES, "2.105.0", withdrawn).chosen)
        self.assertIsNone(select(GH_RELEASES, "2.106.0", GH_ADVISORIES).chosen)

    def resolve(
        self, tool: dict[str, Any], releases: list[sources.Release], answer: Response
    ) -> tuple[dict[str, Any], mock.Mock]:
        row: dict[str, Any] = {"tool": "gh"}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump.resolve_mod, "list_releases", return_value=releases),
            mock.patch.object(bump.resolve_mod, "planned_edits", return_value=([], "checked")),
            mock.patch.object(runtime, "gh_response", return_value=answer) as gh,
        ):
            pin = Path(tmp, "pin.txt")
            pin.write_text("gh=2.105.0\n", encoding="utf-8")
            pinned = {**tool, "file": str(pin), "version": {"regex": r"^gh=([0-9.]+)$"}}
            bump.resolve_tool(row, pinned, POLICY, NOW, Path(tmp) / "work")
        return row, gh

    def test_resolve_reads_advisories_only_while_the_cooldown_holds_a_release(self) -> None:
        listed: Response = (200, {}, json.dumps(GH_ADVISORIES))
        row, gh = self.resolve(GH_TOOL, GH_RELEASES, listed)
        self.assertEqual(gh.call_count, 1)
        self.assertTrue(gh.call_args.args[0].startswith("repos/cli/cli/security-advisories?"))
        self.assertEqual(row["target"], "2.106.0")
        self.assertEqual(row["securityBypass"], list(GH_FIXED_IN_2_106))
        self.assertEqual(row["targetCooldown"], 0)
        self.assertEqual(bump.tag_cooldown([{**row, "sourceType": "github-tag"}]), 0)
        body = bump.pr_body(
            {"paths": [], "targets": "t"}, [{**row, "class": "third-party", "edits": []}], "u", "p", []
        )
        self.assertIn(f"fixes {', '.join(GH_FIXED_IN_2_106)}", body)

        _, gh = self.resolve(GH_TOOL, [release("2.106.0", 10)], listed)
        gh.assert_not_called()

    def test_resolve_matches_the_advisories_to_the_tools_package(self) -> None:
        listed: Response = (200, {}, json.dumps(GH_ADVISORIES))
        unnamed = {k: v for k, v in GH_TOOL.items() if k != "advisoryPackage"}
        row, gh = self.resolve(unnamed, GH_RELEASES, listed)
        gh.assert_not_called()
        self.assertEqual(row["outcome"], "held-by-cooldown")

        named_by_source = {**THIRD, "source": {"type": "npm", "package": "gh"}, "advisories": "cli/cli"}
        row, gh = self.resolve(named_by_source, GH_RELEASES, listed)
        self.assertEqual(gh.call_count, 1)
        self.assertIsNone(row["target"], f"cli/cli's advisories name {GH}, not the npm package gh")

    def test_an_unread_advisory_list_keeps_the_cooldown_and_says_so(self) -> None:
        row, _ = self.resolve(GH_TOOL, GH_RELEASES, (403, {}, "{}"))
        self.assertEqual(row["outcome"], "held-by-cooldown")
        self.assertIsNone(row["target"])
        self.assertEqual(row["detail"], "cooldown kept: cli/cli security advisories unread (HTTP 403)")


if __name__ == "__main__":
    unittest.main()
