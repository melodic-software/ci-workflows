from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import advisories
import github_pr
import pins
import policy
import resolve as resolve_mod
import runtime
import sources
from advisories import Package
from runtime import BumpError
from test_bump import NOW, POLICY, THIRD, bump, dry_run_prepare, release
from test_helpers import TextRulesTestCase
from test_winget import Response

GH = Package("go", "github.com/cli/cli/v2")
GH_TOOL = {
    **THIRD,
    "source": {"type": "github-release", "repo": "cli/cli", "tagPrefix": "v"},
    "advisoryPackage": {"ecosystem": "go", "name": GH.name},
}


def advisory(
    ghsa: str,
    vulnerable: str | None,
    patched: str | None,
    package: Package = GH,
    kind: str = "reviewed",
) -> dict[str, Any]:
    return {
        "ghsa_id": ghsa,
        "type": kind,
        "withdrawn_at": None,
        "vulnerabilities": [
            {
                "package": {"ecosystem": package.ecosystem, "name": package.name},
                "vulnerable_version_range": vulnerable,
                "first_patched_version": patched,
            }
        ],
    }


GH_ADVISORIES = [
    advisory("GHSA-8cg3-r6g9-fpg2", ">= 2.10.0, < 2.96.0", "2.96.0"),
    advisory("GHSA-mm27-mwq9-fr5g", "< 2.97.0", "2.97.0"),
    advisory("GHSA-4fjg-2h4q-fwg3", "< 2.97.0", "2.97.0"),
    advisory("GHSA-cg6r-mpgc-h9mm", "< 2.97.0", "2.97.0"),
]
GH_FIXED_IN_2_97 = ("GHSA-4fjg-2h4q-fwg3", "GHSA-cg6r-mpgc-h9mm", "GHSA-mm27-mwq9-fr5g")
GH_RELEASES = [release("2.98.0", 0), release("2.97.1", 0.5), release("2.97.0", 1)]


def select(
    releases: list[sources.Release],
    current: str,
    found: list[dict[str, Any]],
    package: Package = GH,
) -> Any:
    held = bump.select(releases, current, POLICY, THIRD, NOW)
    return bump.policy_mod.security_fix(held, current, found, package)


class AdvisoryBypassTest(TextRulesTestCase):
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
        self.assertFalse(
            affects("< lychee-v0.24.0", (0, 1, 0)), "an unparsed range covers nothing"
        )
        self.assertFalse(affects(None, (0, 1, 0)))

    def test_the_oldest_release_fixing_the_pins_advisories_skips_the_cooldown(
        self,
    ) -> None:
        self.assertIsNone(bump.select(GH_RELEASES, "2.96.0", POLICY, THIRD, NOW).chosen)
        sel = select(GH_RELEASES, "2.96.0", GH_ADVISORIES)
        self.assertEqual(sel.chosen.version, "2.97.0", "the minimum fixed version")
        self.assertEqual(sel.bypass, GH_FIXED_IN_2_97)
        self.assertEqual(sel.latest.version, "2.98.0")

    def test_an_advisory_fixed_later_moves_the_bypass_to_that_release(self) -> None:
        later = advisory("GHSA-late", "< 2.97.1", "2.97.1")
        sel = select(GH_RELEASES, "2.96.0", [*GH_ADVISORIES, later])
        self.assertEqual(sel.chosen.version, "2.97.1")
        self.assertEqual(sel.bypass, tuple(sorted(("GHSA-late", *GH_FIXED_IN_2_97))))

    def test_only_a_github_reviewed_advisory_skips_the_cooldown(self) -> None:
        for kind in ("unreviewed", "malware", ""):
            with self.subTest(kind=kind):
                found = [{**a, "type": kind} for a in GH_ADVISORIES]
                self.assertIsNone(select(GH_RELEASES, "2.96.0", found).chosen)
        repository = [
            {k: v for k, v in a.items() if k != "type"} for a in GH_ADVISORIES
        ]
        self.assertIsNone(
            select(GH_RELEASES, "2.96.0", repository).chosen,
            "a repository advisory carries no reviewed type",
        )

    def test_an_advisory_naming_another_package_never_applies(self) -> None:
        other = Package("go", "package-b")
        found = [advisory("GHSA-b", "< 2.98.0", "2.98.0", package=other)]
        self.assertIsNone(select(GH_RELEASES, "2.96.0", found).chosen)
        self.assertIsNone(
            select(
                GH_RELEASES,
                "2.96.0",
                GH_ADVISORIES,
                Package("go", "github.com/cli/cli"),
            ).chosen
        )
        self.assertIsNone(
            select(GH_RELEASES, "2.96.0", GH_ADVISORIES, Package("npm", GH.name)).chosen
        )
        self.assertEqual(
            select(GH_RELEASES, "2.96.0", found, other).bypass, ("GHSA-b",)
        )

    def test_a_package_name_compares_as_its_ecosystem_compares_names(self) -> None:
        def same(listed: Package, wanted: Package) -> bool:
            return advisories.affects(
                advisory("GHSA-x", "< 2.0", None, listed), (1, 0), wanted
            )

        self.assertTrue(same(Package("pip", "Django"), Package("pip", "django")))
        self.assertTrue(
            same(Package("pip", "zope.interface"), Package("pip", "Zope_Interface"))
        )
        self.assertTrue(
            same(
                Package("nuget", "Newtonsoft.Json"), Package("nuget", "newtonsoft.json")
            )
        )
        self.assertFalse(
            same(Package("npm", "JSONStream"), Package("npm", "jsonstream"))
        )
        self.assertFalse(same(Package("go", "github.com/Cli/cli/v2"), GH))

    def test_a_range_that_does_not_parse_keeps_every_release_on_its_cooldown(
        self,
    ) -> None:
        for vulnerable in (">= 2.97.0-0, < 2.97.2", None):
            with self.subTest(vulnerable=vulnerable):
                unknown = advisory("GHSA-pre", "< 2.96.5", "2.96.5")
                unknown["vulnerabilities"].append(
                    {
                        **unknown["vulnerabilities"][0],
                        "vulnerable_version_range": vulnerable,
                    }
                )
                self.assertIsNone(
                    select(GH_RELEASES, "2.96.0", [*GH_ADVISORIES, unknown]).chosen
                )
        other = advisory("GHSA-o", ">= 1.0.0-rc1", None, Package("go", "package-b"))
        self.assertEqual(
            select(GH_RELEASES, "2.96.0", [*GH_ADVISORIES, other]).bypass,
            GH_FIXED_IN_2_97,
        )

    def test_the_patched_version_must_be_at_or_below_the_release(self) -> None:
        later = [advisory("GHSA-p", "<= 2.96.0", "2.98.0")]
        sel = select(GH_RELEASES, "2.96.0", later)
        self.assertEqual(
            sel.chosen.version, "2.98.0", "2.97.0 is outside the range, not patched"
        )
        self.assertEqual(sel.bypass, ("GHSA-p",))
        for patched in (None, "", "2.97.0-rc1", "next"):
            with self.subTest(patched=patched):
                unpatched = [advisory("GHSA-n", "<= 2.96.0", patched)]
                self.assertIsNone(select(GH_RELEASES, "2.96.0", unpatched).chosen)

    def test_a_release_exposed_to_an_advisory_the_pin_is_not_never_skips(self) -> None:
        regression = advisory("GHSA-reg", ">= 2.97.0, < 2.97.1", "2.97.1")
        sel = select(GH_RELEASES, "2.96.0", [*GH_ADVISORIES, regression])
        self.assertEqual(sel.chosen.version, "2.97.1", "2.97.0 brings GHSA-reg")
        self.assertEqual(sel.bypass, GH_FIXED_IN_2_97)
        unfixed = advisory("GHSA-open", ">= 2.97.0", None)
        self.assertIsNone(
            select(GH_RELEASES, "2.96.0", [*GH_ADVISORIES, unfixed]).chosen
        )

    def test_a_security_fix_leaves_its_group_so_no_other_wait_holds_it(self) -> None:
        tools = {n: {"class": "third-party", "file": "f"} for n in ("gh", "tag")}

        def resolve(row: dict[str, Any], *_: Any, **__: Any) -> list[pins.PinEdit]:
            fix = row["tool"] == "gh"
            row["current"], row["target"] = (
                ("2.96.0", "2.97.0") if fix else ("1.2.0", "1.3.0")
            )
            row["sourceType"], row["targetCooldown"] = "github-tag", 0 if fix else 7
            if fix:
                row["securityBypass"] = list(GH_FIXED_IN_2_97)
            pin = pins.YqLinePin(Path("f"), row["tool"])
            return [pins.PinEdit(pin, row["current"], row["target"], 1)]

        bumps, rows = dry_run_prepare("g", tools, resolve)
        own = next(b for b in bumps if b["name"] == "gh")
        self.assertEqual(own["split"], "security-fix")
        self.assertEqual({r["tool"]: r["bump"] for r in rows}, {"gh": "gh", "tag": "g"})
        self.assertEqual(bump.tag_cooldown([r for r in rows if r["bump"] == "gh"]), 0)

    def test_no_bypass_once_aged_withdrawn_or_with_the_pin_unaffected(self) -> None:
        aged = [release("2.98.0", 5), release("2.97.0", 6)]
        sel = select(aged, "2.96.0", GH_ADVISORIES)
        self.assertEqual(sel.chosen.version, "2.98.0")
        self.assertEqual(sel.bypass, ())
        withdrawn = [
            {**a, "withdrawn_at": "2026-12-01T00:00:00Z"} for a in GH_ADVISORIES
        ]
        self.assertIsNone(select(GH_RELEASES, "2.96.0", withdrawn).chosen)
        self.assertIsNone(select(GH_RELEASES, "2.97.0", GH_ADVISORIES).chosen)

    def resolve(
        self, tool: dict[str, Any], releases: list[sources.Release], answer: Response
    ) -> tuple[dict[str, Any], mock.Mock]:
        row: dict[str, Any] = {"tool": "gh"}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump.resolve_mod, "list_releases", return_value=releases),
            mock.patch.object(
                bump.resolve_mod, "planned_edits", return_value=([], "checked")
            ),
            mock.patch.object(runtime, "gh_response", return_value=answer) as gh,
        ):
            pin = Path(tmp, "pin.txt")
            pin.write_text("gh=2.96.0\n", encoding="utf-8")
            pinned = {**tool, "file": str(pin), "version": {"regex": r"^gh=([0-9.]+)$"}}
            run = resolve_mod.ResolveContext(POLICY, NOW)
            bump.resolve_tool(row, pinned, Path(tmp) / "work", run)
        return row, gh

    def test_resolve_reads_advisories_only_while_the_cooldown_holds_a_release(
        self,
    ) -> None:
        listed: Response = (200, {}, json.dumps(GH_ADVISORIES))
        row, gh = self.resolve(GH_TOOL, GH_RELEASES, listed)
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(
            gh.call_args.args[0],
            "advisories?type=reviewed&ecosystem=go&affects=github.com%2Fcli%2Fcli%2Fv2&per_page=100",
        )
        self.assertEqual(row["target"], "2.97.0")
        self.assertEqual(row["securityBypass"], list(GH_FIXED_IN_2_97))
        self.assertEqual(row["targetCooldown"], 0)
        self.assertEqual(bump.tag_cooldown([{**row, "sourceType": "github-tag"}]), 0)
        body = bump.pr_body(
            {"paths": [], "targets": "t"},
            [{**row, "class": "third-party", "edits": []}],
            "u",
            "p",
            [],
        )
        self.assertIn(f"fixes {', '.join(GH_FIXED_IN_2_97)}, the GitHub-reviewed", body)

        _, gh = self.resolve(GH_TOOL, [release("2.97.0", 10)], listed)
        gh.assert_not_called()

    def test_a_failed_download_of_the_rules_loses_no_pull_request_text(self) -> None:
        bump_info = {"paths": [], "targets": "t"}
        with mock.patch.object(
            policy, "standards_checkout", side_effect=BumpError("checkout.sh failed")
        ):
            body = bump.pr_body(bump_info, [], "u", "p", [])
        self.assertEqual(body, bump.pr_body(bump_info, [], "u", "p", []))

    def test_a_text_that_is_cut_keeps_its_marker_within_the_limit_of_github(
        self,
    ) -> None:
        bump_info = {"paths": [], "targets": "one two"}
        body = bump.pr_body(bump_info, [], "u", "p", ["x" * 70_000])
        self.assertLessEqual(len(body), 65_536)
        marker = github_pr.TARGETS_MARKER.search(body)
        self.assertEqual(marker and marker.group(1), "one two")

    def test_unusable_rules_show_a_warning_and_lose_no_pull_request_text(self) -> None:
        printed = io.StringIO()
        with (
            tempfile.TemporaryDirectory() as empty,
            mock.patch.object(policy, "standards_checkout", return_value=Path(empty)),
            contextlib.redirect_stdout(printed),
        ):
            body = bump.pr_body({"paths": [], "targets": "t"}, [], "u", "p", [])
        self.assertTrue(body.startswith("## Summary\n"))
        self.assertIn("::warning::This text takes its names from", printed.getvalue())

    def test_resolve_matches_the_advisories_to_the_tools_package(self) -> None:
        listed: Response = (200, {}, json.dumps(GH_ADVISORIES))
        unnamed = {k: v for k, v in GH_TOOL.items() if k != "advisoryPackage"}
        row, gh = self.resolve(unnamed, GH_RELEASES, listed)
        gh.assert_not_called()
        self.assertEqual(row["outcome"], "held-by-cooldown")

        named_by_source = {**THIRD, "source": {"type": "npm", "package": "gh"}}
        row, gh = self.resolve(named_by_source, GH_RELEASES, listed)
        self.assertEqual(
            gh.call_args.args[0],
            "advisories?type=reviewed&ecosystem=npm&affects=gh&per_page=100",
        )
        self.assertIsNone(
            row["target"], f"the listed advisories name go {GH.name}, not npm gh"
        )

        with self.assertRaisesRegex(
            BumpError, "advisoryPackage needs an ecosystem and a name"
        ):
            self.resolve({**GH_TOOL, "advisoryPackage": GH.name}, GH_RELEASES, listed)

    def test_an_unread_advisory_list_fails_the_tool(self) -> None:
        unread = f"go {GH.name} reviewed advisories unread \\(HTTP 403\\)"
        with self.assertRaisesRegex(BumpError, unread):
            self.resolve(GH_TOOL, GH_RELEASES, (403, {}, "{}"))
        tools: dict[str, dict[str, Any]] = {
            "gh": {**GH_TOOL, "file": "f"},
            "tag": {"class": "third-party", "file": "f"},
        }

        def resolve(row: dict[str, Any], *_: Any, **__: Any) -> None:
            if row["tool"] == "gh":
                raise BumpError(
                    "go github.com/cli/cli/v2 reviewed advisories unread (HTTP 403)"
                )
            row["outcome"] = "current"

        prs = mock.Mock(
            side_effect=lambda b: [{"number": 7}] if b.endswith("/gh") else []
        )
        bumps, rows = dry_run_prepare("g", tools, resolve, prs)
        self.assertEqual(rows[0]["outcome"], "failed")
        self.assertNotIn("version-bump/gh", [c.args[0] for c in prs.call_args_list])
        self.assertNotIn(
            7, [b.get("stalePr") for b in bumps], "an open security fix stays open"
        )


if __name__ == "__main__":
    unittest.main()
