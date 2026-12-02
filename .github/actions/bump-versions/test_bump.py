"""Unit tests for the version-bump engine: selection, pins, verification and hooks."""

from __future__ import annotations

import base64
import contextlib
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

SCRIPT = Path(__file__).resolve().parent / "bump.py"
_spec = importlib.util.spec_from_file_location("version_bump", SCRIPT)
if _spec is None or _spec.loader is None:
    raise ImportError(SCRIPT)
bump = importlib.util.module_from_spec(_spec)
sys.modules["version_bump"] = bump
_spec.loader.exec_module(bump)

POLICY = {"cooldownDays": {"own": 0, "patch": 3, "minor": 3, "major": 7}}
THIRD = {"class": "third-party"}
NOW = dt.datetime(2026, 11, 2, 12, tzinfo=dt.UTC)
DISARMED = mock.Mock(returncode=0, stderr="")


def release(version: str, days_old: float) -> object:
    return bump.Release(version, f"v{version}", NOW - dt.timedelta(days=days_old))


class VersionClassTest(unittest.TestCase):
    def test_parse_rejects_prereleases(self) -> None:
        self.assertEqual(bump.parse_version("2.15.1"), (2, 15, 1))
        self.assertIsNone(bump.parse_version("2.16.0-rc.1"))
        self.assertIsNone(bump.parse_version("v2.16.0"))

    def test_parse_ignores_a_numeric_build_suffix(self) -> None:
        self.assertEqual(bump.parse_version("25.0.5.1+2"), (25, 0, 5, 1))
        self.assertIsNone(bump.parse_version("2.0.0+incompatible"))
        self.assertIsNone(bump.parse_version("25.0.5+8.0.LTS"))

    def test_classes(self) -> None:
        self.assertEqual(bump.change_class("2.13.2", "2.13.3"), "patch")
        self.assertEqual(bump.change_class("2.13.2", "2.15.0"), "minor")
        self.assertEqual(bump.change_class("2.13.2", "3.0.0"), "major")
        self.assertEqual(bump.change_class("2026.9.12", "2026.10.24"), "minor")
        self.assertEqual(bump.change_class("2026.12.3", "2027.1.0"), "major")

    def test_below_one_a_minor_move_is_major(self) -> None:
        self.assertEqual(bump.change_class("0.24.2", "0.25.0"), "major")
        self.assertEqual(bump.change_class("0.24.2", "0.24.3"), "patch")
        self.assertEqual(bump.change_class("0.38.2", "1.0.0"), "major")
        self.assertEqual(bump.cooldown_days(POLICY, THIRD, "0.38.2", "0.39.0"), 7)

    def test_line_major_below_one_keeps_the_minor(self) -> None:
        self.assertFalse(bump.in_line((0, 24, 2), (0, 25, 0), "major"))
        self.assertTrue(bump.in_line((0, 24, 2), (0, 24, 3), "major"))
        self.assertTrue(bump.in_line((1, 4, 0), (1, 5, 0), "major"))
        self.assertFalse(bump.in_line((1, 4, 0), (2, 0, 0), "major"))

    def test_cooldown_by_class_and_override(self) -> None:
        self.assertEqual(bump.cooldown_days(POLICY, THIRD, "1.0.0", "1.0.1"), 3)
        self.assertEqual(bump.cooldown_days(POLICY, THIRD, "1.0.0", "2.0.0"), 7)
        self.assertEqual(
            bump.cooldown_days(POLICY, {"class": "own"}, "1.0.0", "2.0.0"), 0
        )
        override = {"class": "third-party", "cooldownDays": 0}
        self.assertEqual(bump.cooldown_days(POLICY, override, "1.0.0", "2.0.0"), 0)


class DotnetChannelTest(unittest.TestCase):
    INDEX: ClassVar[dict[str, Any]] = {
        "releases-index": [
            {
                "channel-version": "13.0",
                "support-phase": "preview",
                "release-type": "sts",
                "latest-sdk": "13.0.100-preview.1",
                "latest-release-date": "2026-10-01",
                "releases.json": "https://builds.dotnet.microsoft.com/dotnet/release-metadata/13.0/releases.json",
            },
            {
                "channel-version": "12.0",
                "support-phase": "active",
                "release-type": "lts",
                "latest-sdk": "12.0.100",
                "latest-release-date": "2026-10-20",
                "releases.json": "https://builds.dotnet.microsoft.com/dotnet/release-metadata/12.0/releases.json",
            },
            {
                "channel-version": "11.0",
                "support-phase": "active",
                "release-type": "sts",
                "latest-sdk": "11.0.100",
                "latest-release-date": "2025-11-10",
                "releases.json": "https://builds.dotnet.microsoft.com/dotnet/release-metadata/11.0/releases.json",
            },
            {
                "channel-version": "9.0",
                "support-phase": "eol",
                "release-type": "sts",
                "latest-sdk": "9.0.300",
                "latest-release-date": "2025-10-01",
                "releases.json": "https://builds.dotnet.microsoft.com/dotnet/release-metadata/9.0/releases.json",
            },
            {
                "channel-version": "12.1",
                "support-phase": "active",
                "release-type": "sts",
                "latest-sdk": "12.1.100",
                "latest-release-date": "2026-10-20",
                "releases.json": "https://builds.dotnet.microsoft.com/dotnet/release-metadata/12.1/releases.json",
            },
        ]
    }

    CHANNEL_12_DOC: ClassVar[dict[str, Any]] = {
        "releases": [
            {
                "release-version": "12.0.1",
                "release-date": "2026-11-01",
                "sdk": {
                    "version": "12.0.101",
                    "files": [{"hash": "c" * 128}],
                },
            },
            {
                "release-version": "12.0.0",
                "release-date": "2026-10-20",
                "sdk": {
                    "version": "12.0.100",
                    "files": [{"hash": "a" * 128}, {"hash": "b" * 128}],
                },
            },
            {
                "release-version": "12.0.0-rc.2",
                "release-date": "2026-10-01",
                "sdk": {
                    "version": "12.0.100-rc.2",
                    "files": [{"hash": "d" * 128}],
                },
            },
        ]
    }

    def test_parses_only_supported_stable_major_channels(self) -> None:
        rels = bump.dotnet_channel_releases(self.INDEX)
        self.assertEqual([r.version for r in rels], ["12", "11"])
        self.assertEqual(rels[0].tag, "12.0")
        self.assertEqual(rels[0].date, bump.UNDATED)
        self.assertEqual(
            bump.release_url({"type": "dotnet-channel"}, rels[0]),
            "https://github.com/dotnet/core/blob/main/release-notes/12.0/README.md",
        )

    def test_dates_channel_by_ga_release_not_latest_patch(self) -> None:
        rels = bump.dotnet_channel_releases(self.INDEX)
        with mock.patch.object(
            bump, "http_json", return_value=self.CHANNEL_12_DOC
        ) as fetched:
            dated = bump.date_tags({"type": "dotnet-channel"}, rels, "11")
        fetched.assert_called_once_with(
            "https://builds.dotnet.microsoft.com/dotnet/release-metadata/12.0/releases.json"
        )
        self.assertEqual(dated[0].date, dt.datetime(2026, 10, 20, tzinfo=dt.UTC))
        sel = bump.select(dated, "11", POLICY, THIRD, NOW)
        self.assertEqual(sel.cooldown, 7)
        self.assertIsNotNone(sel.chosen)
        self.assertEqual(sel.chosen.version, "12")  # type: ignore[union-attr]

        too_fresh = dt.datetime(2026, 10, 25, 12, tzinfo=dt.UTC)
        held = bump.select(dated, "11", POLICY, THIRD, too_fresh)
        self.assertEqual(held.latest.version, "12")  # type: ignore[union-attr]
        self.assertIsNone(held.chosen)

    def test_ga_date_rejects_channel_without_stable_releases(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "no dated stable releases"):
            bump.dotnet_channel_ga_date(
                {"releases": [{"release-version": "12.0.0-rc.1", "release-date": "2026-10-01"}]},
                "12.0",
            )

    def test_verifier_checks_releases_json_sha512_digests(self) -> None:
        rel = bump.dotnet_channel_releases(self.INDEX)[0]
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "http_json", return_value=self.CHANNEL_12_DOC),
        ):
            v = bump.Verifier(
                {"source": {"type": "dotnet-channel"}}, rel, Path(tmp), POLICY
            )
            v.registry()
        self.assertIn("12.0 (lts): SDK 12.0.100", v.verification())
        self.assertIn("2 SHA-512 file digests", v.verification())

    def test_verifier_rejects_missing_sdk_digests(self) -> None:
        rel = bump.dotnet_channel_releases(self.INDEX)[0]
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "http_json", return_value={"releases": []}),
            self.assertRaisesRegex(bump.BumpError, "no SHA-512 digests"),
        ):
            v = bump.Verifier(
                {"source": {"type": "dotnet-channel"}}, rel, Path(tmp), POLICY
            )
            v.registry()


class DotnetSdkTest(unittest.TestCase):
    DOC: ClassVar[dict[str, Any]] = {
        "releases": [
            {
                "release-date": "2026-12-09",
                "sdk": {"version": "11.0.101"},
                "sdks": [{"version": "11.0.101"}, {"version": "11.0.200"}],
            },
            {"release-date": "2026-11-10", "sdk": {"version": "11.0.100"}},
            {"release-date": "2026-10-25", "sdk": {"version": "11.0.100-rc.3.26522.148"}},
            {"release-date": "", "sdk": {"version": "11.0.99"}},
        ]
    }

    def test_lists_each_stable_sdk_dated_by_its_release(self) -> None:
        rels = bump.dotnet_sdk_releases(self.DOC, "11.0")
        self.assertEqual(
            [(r.version, r.date.date().isoformat()) for r in rels],
            [
                ("11.0.101", "2026-12-09"),
                ("11.0.200", "2026-12-09"),
                ("11.0.100", "2026-11-10"),
            ],
        )
        self.assertEqual(
            bump.release_url({"type": "dotnet-sdk"}, rels[0]),
            "https://github.com/dotnet/core/blob/main/release-notes/11.0/README.md",
        )

    def test_lists_sdks_of_every_supported_channel(self) -> None:
        index = {
            "releases-index": [
                {
                    "channel-version": "11.0",
                    "support-phase": "active",
                    "latest-sdk": "11.0.100",
                    "latest-release-date": "2026-11-10",
                    "releases.json": "https://example.test/11.0/releases.json",
                },
                {
                    "channel-version": "12.0",
                    "support-phase": "preview",
                    "latest-sdk": "12.0.100-preview.1",
                    "latest-release-date": "2026-11-10",
                    "releases.json": "https://example.test/12.0/releases.json",
                },
            ]
        }
        with mock.patch.object(bump, "http_json", side_effect=[index, self.DOC]) as got:
            rels = bump.dotnet_sdk_list({}, POLICY, NOW)
        self.assertEqual(got.call_args.args, ("https://example.test/11.0/releases.json",))
        self.assertEqual(len(rels), 3)


class GoDevTest(unittest.TestCase):
    def test_keeps_stable_releases_undated(self) -> None:
        rels = bump.go_dev_releases(
            [
                {"version": "go1.28rc1", "stable": False},
                {"version": "go1.27.4", "stable": True},
                {"version": "go1.20", "stable": True},
            ]
        )
        self.assertEqual(
            [(r.version, r.tag) for r in rels],
            [("1.27.4", "go1.27.4"), ("1.20", "go1.20")],
        )
        self.assertEqual(rels[0].date, bump.UNDATED)
        self.assertEqual(
            bump.release_url({"type": "go-dev"}, rels[0]),
            "https://go.dev/doc/devel/release#go1.27.4",
        )

    def test_dates_by_the_golang_go_tag(self) -> None:
        commit = {"commit": {"committer": {"date": "2026-11-04T17:00:00Z"}}}
        rels = [bump.Release("1.27.5", "go1.27.5", bump.UNDATED)]
        with mock.patch.object(bump, "gh_json", return_value=commit) as got:
            dated = bump.date_tags({"type": "go-dev"}, rels, "1.27.4")
        got.assert_called_once_with("repos/golang/go/commits/go1.27.5")
        self.assertEqual(dated[0].date, dt.datetime(2026, 11, 4, 17, tzinfo=dt.UTC))


class AdoptiumTest(unittest.TestCase):
    ASSETS: ClassVar[list[dict[str, Any]]] = [
        {"release_name": "jdk-25.0.5.1+2", "timestamp": "2026-11-18T19:34:09Z"},
        {"release_name": "jdk-25.0.5+8", "timestamp": "2026-10-22T08:18:33Z"},
        {"release_name": "jdk8u472-b08", "timestamp": "2026-10-22T08:18:33Z"},
    ]

    def test_version_is_the_release_name_and_orders_numerically(self) -> None:
        rels = bump.adoptium_releases(self.ASSETS)
        self.assertEqual([r.version for r in rels], ["25.0.5.1+2", "25.0.5+8"])
        self.assertEqual(
            bump.release_url({"type": "adoptium"}, rels[0]),
            "https://github.com/adoptium/temurin25-binaries/releases/tag/jdk-25.0.5.1%2B2",
        )
        later = NOW + dt.timedelta(days=30)
        sel = bump.select(rels, "25.0.5+8", POLICY, THIRD, later)
        self.assertEqual(sel.chosen.version, "25.0.5.1+2")  # type: ignore[union-attr]

    def test_pin_round_trips_through_the_mise_format(self) -> None:
        tool = {"format": "temurin-{version}.0.LTS"}
        self.assertEqual(bump.pinned_version(tool, "temurin-25.0.5+8.0.LTS"), "25.0.5+8")
        self.assertEqual(
            bump.fill(tool["format"], "25.0.5.1+2"), "temurin-25.0.5.1+2.0.LTS"
        )

    def test_lists_only_lts_lines(self) -> None:
        lts = {"available_lts_releases": [25]}
        with mock.patch.object(bump, "http_json", side_effect=[lts, self.ASSETS]) as got:
            rels = bump.adoptium_list({}, POLICY, NOW)
        self.assertIn("/assets/feature_releases/25/ga?", got.call_args.args[0])
        self.assertEqual(got.call_count, 2)
        self.assertEqual(len(rels), 2)


class SelectTest(unittest.TestCase):
    def test_latest_past_cooldown_is_taken(self) -> None:
        sel = bump.select(
            [release("1.2.0", 5), release("1.1.0", 20)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(sel.chosen.version, "1.2.0")
        self.assertEqual(sel.latest.version, "1.2.0")
        self.assertEqual(bump.days_between(sel.oldest_newer.date, NOW), 20)

    def test_young_latest_falls_back_to_older_release(self) -> None:
        sel = bump.select(
            [release("1.2.0", 1), release("1.1.0", 4)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(sel.latest.version, "1.2.0")
        self.assertEqual(sel.chosen.version, "1.1.0")

    def test_major_waits_seven_days_while_minor_waits_three(self) -> None:
        sel = bump.select(
            [release("2.0.0", 5), release("1.3.0", 5)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(sel.chosen.version, "1.3.0")
        self.assertEqual(sel.cooldown, 7)

    def test_nothing_past_cooldown(self) -> None:
        sel = bump.select([release("1.0.1", 2)], "1.0.0", POLICY, THIRD, NOW)
        self.assertIsNone(sel.chosen)
        self.assertEqual(sel.latest.version, "1.0.1")

    def test_own_release_has_no_cooldown(self) -> None:
        sel = bump.select(
            [release("2.16.0", 0)], "2.15.1", POLICY, {"class": "own"}, NOW
        )
        self.assertEqual(sel.chosen.version, "2.16.0")

    def test_never_downgrades_and_ignores_prereleases(self) -> None:
        rels = [release("0.9.0", 30), release("1.0.0", 30), release("1.1.0-rc1", 30)]
        sel = bump.select(rels, "1.0.0", POLICY, THIRD, NOW)
        self.assertIsNone(sel.latest)
        self.assertIsNone(sel.chosen)


class SumsTest(unittest.TestCase):
    SUMS = "\n".join(
        [
            f"{'a' * 64}  ./tool-linux-x64",
            f"{'b' * 64}  ./tool-linux-x64.sig",
            f"{'c' * 64} *tool-win.exe",
            f"{'d' * 64}  dup",
            f"{'e' * 64}  dup",
            "-----BEGIN PGP SIGNATURE-----",
        ]
    )

    def test_exact_name_once(self) -> None:
        sums = bump.parse_sums(self.SUMS)
        self.assertEqual(bump.lookup_sum(sums, "tool-linux-x64", "sha256"), "a" * 64)
        self.assertEqual(bump.lookup_sum(sums, "tool-win.exe", "sha256"), "c" * 64)

    def test_missing_duplicate_or_wrong_length_fails(self) -> None:
        sums = bump.parse_sums(self.SUMS)
        for name, algo in (
            ("tool", "sha256"),
            ("dup", "sha256"),
            ("tool-linux-x64", "sha512"),
        ):
            with self.subTest(name=name, algo=algo), self.assertRaises(bump.BumpError):
                bump.lookup_sum(sums, name, algo)

    def test_case(self) -> None:
        self.assertEqual(bump.apply_case("ab", "upper"), "AB")
        self.assertEqual(bump.apply_case("AB", None), "ab")


class DecodedTextTest(unittest.TestCase):
    def test_utf16_with_a_bom_and_utf8(self) -> None:
        self.assertEqual(bump.decoded_text("a  b".encode("utf-16")), "a  b")
        self.assertEqual(bump.decoded_text(b"a  b"), "a  b")


class RewriteTest(unittest.TestCase):
    def test_replace_on_line_keeps_quotes_and_other_lines(self) -> None:
        text = 'a:\n  version: "1.0.0"\n  other: "1.0.0"\n'
        self.assertEqual(
            bump.replace_on_line(text, 2, "1.0.0", "1.1.0"),
            'a:\n  version: "1.1.0"\n  other: "1.0.0"\n',
        )

    def test_locate_line_ignores_yq_offset_after_header_comments(self) -> None:
        text = '# header\n# more\ncalibre:\n  version: "9.16.0"\n  other: "9.16.0"\n'
        self.assertEqual(bump.locate_line(text, ".calibre.version", "9.16.0", 2), 4)

    def test_locate_line_list_entries_and_ambiguity(self) -> None:
        text = "files:\n  - path: a\n    url: u/a\n  - path: b\n    url: u/b\n"
        self.assertEqual(bump.locate_line(text, ".files[1].url", "u/b", 1), 5)
        dup = "a:\n  v: 1.0\nb:\n  v: 1.0\n"
        self.assertEqual(bump.locate_line(dup, ".b.v", "1.0", 4), 4)
        with self.assertRaises(bump.BumpError):
            bump.locate_line(dup, ".b.v", "1.0", 3)

    def test_locate_line_quoted_key(self) -> None:
        text = 'tools:\n  "go:x.org/a/cmd/b": "0.52.0"\n  "go:x.org/a/c": "0.52.0"\n'
        path = '.tools."go:x.org/a/cmd/b"'
        self.assertEqual(bump.locate_line(text, path, "0.52.0", 0), 2)

    def test_locate_line_flow_map_entries(self) -> None:
        text = (
            "winget:\n"
            '  - {id: A.B, version: "33.0.1", updates: lock}\n'
            '  - {id: C.D, version: "33.0.10"}\n'
            "bun:\n"
            '  - {package: "@biomejs/biome", version: "2.6.8"}\n'
            "  - {version: 6.48.0, package: knip}\n"
        )
        self.assertEqual(bump.locate_line(text, ".winget[0].version", "33.0.1", 0), 2)
        path = '.bun[] | select(.package == "@biomejs/biome") | .version'
        self.assertEqual(bump.locate_line(text, path, "2.6.8", 0), 5)
        path = '.bun[] | select(.package == "knip") | .version'
        self.assertEqual(bump.locate_line(text, path, "6.48.0", 0), 6)
        with self.assertRaises(bump.BumpError):
            bump.locate_line(text, ".winget[0].id", "33.0.1", 0)
        nested = 'tools:\n  biome: {version: 2.6.8}\n  "npm:knip": {pin: x, version: "6.48.0"}\n'
        self.assertEqual(bump.locate_line(nested, ".tools.biome.version", "2.6.8", 0), 2)
        path = '.tools."npm:knip".version'
        self.assertEqual(bump.locate_line(nested, path, "6.48.0", 0), 3)

    def test_replace_on_line_refuses_ambiguity(self) -> None:
        with self.assertRaises(bump.BumpError):
            bump.replace_on_line("x: 1.0 1.0\n", 1, "1.0", "2.0")

    def test_fill(self) -> None:
        self.assertEqual(bump.fill("v{version}/{path}", "1.2", "a.zsh"), "v1.2/a.zsh")


class PublishGuardTest(unittest.TestCase):
    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)

    def test_own_prs_reads_again_while_mergeable_is_unknown(self) -> None:
        def pr(state: str) -> dict[str, Any]:
            return {"number": 7, "mergeable": state, "author": {"login": "app/melodic-ai"}}

        reads = [[pr("UNKNOWN")], [pr("UNKNOWN")], [pr("CONFLICTING")]]
        with (
            mock.patch.object(bump, "bot_prs", side_effect=reads) as listed,
            mock.patch.object(bump.time, "sleep") as slept,
        ):
            self.assertEqual(bump.own_prs("b", "o/r", "melodic-ai")[0]["mergeable"], "CONFLICTING")
        self.assertEqual(listed.call_count, 3)
        self.assertEqual(slept.call_count, 2)
        stuck = [[pr("UNKNOWN")]] * bump.MERGEABLE_TRIES
        with (
            mock.patch.object(bump, "bot_prs", side_effect=stuck) as listed,
            mock.patch.object(bump.time, "sleep"),
        ):
            self.assertEqual(bump.own_prs("b", "o/r", "melodic-ai")[0]["mergeable"], "UNKNOWN")
        self.assertEqual(listed.call_count, bump.MERGEABLE_TRIES)

    def test_bot_prs_drops_forks_and_humans(self) -> None:
        prs = [
            {"number": 1, "isCrossRepository": True, "author": {"is_bot": True}},
            {"number": 2, "isCrossRepository": False, "author": {"is_bot": False}},
            {
                "number": 3,
                "isCrossRepository": False,
                "author": {"is_bot": True, "login": "app/melodic-ai"},
            },
            {
                "number": 4,
                "isCrossRepository": False,
                "author": {"is_bot": True, "login": "app/dependabot"},
            },
        ]
        with mock.patch.object(bump, "run", return_value=json.dumps(prs)):
            self.assertEqual([p["number"] for p in bump.bot_prs("b")], [3, 4])
            own = bump.own_prs("b", "o/r", "melodic-ai")
            self.assertEqual([p["number"] for p in own], [3])

    def test_tag_source_waits_for_cooldown_from_bot_commit(self) -> None:
        recent = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()
        old = (dt.datetime.now(dt.UTC) - dt.timedelta(days=4)).isoformat()
        row = {"pr": 9, "tagCooldown": 3}
        with (
            mock.patch.object(bump, "run") as run,
            mock.patch.object(bump, "run_raw", return_value=DISARMED) as run_raw,
        ):
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": recent})
            run.assert_not_called()
            self.assertIn("--disable-auto", run_raw.call_args.args[0])
            self.assertFalse(row["autoMerge"])
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": old})
            run.assert_called_once()
            self.assertTrue(row["autoMerge"])

    def test_author_dated_sources_wait_from_first_sighting(self) -> None:
        rows = [
            {"sourceType": "goproxy", "targetCooldown": 3},
            {"sourceType": "github-tag", "targetCooldown": 7},
            {"sourceType": "npm", "targetCooldown": 9},
        ]
        self.assertEqual(bump.tag_cooldown(rows), 7)
        self.assertEqual(bump.tag_cooldown(rows[:1]), 3)
        self.assertEqual(bump.tag_cooldown(rows[2:]), 0)

    def test_disarm_accepts_a_failure_only_where_no_arm_exists(self) -> None:
        failed = mock.Mock(returncode=1, stderr="GraphQL: something went wrong")
        with (
            mock.patch.object(bump, "run_raw", return_value=failed),
            mock.patch.object(bump, "run", return_value="false\n") as run,
        ):
            bump.disarm_auto_merge(9, "o/r")
        self.assertIn("autoMergeRequest", run.call_args.args[0])
        with (
            mock.patch.object(bump, "run_raw", return_value=failed),
            mock.patch.object(bump, "run", return_value="true\n"),
            self.assertRaisesRegex(
                bump.BumpError, "could not disable auto-merge on #9"
            ),
        ):
            bump.disarm_auto_merge(9, "o/r")

    def test_release_source_arms_at_once(self) -> None:
        row = {"pr": 9, "tagCooldown": 0}
        now = dt.datetime.now(dt.UTC).isoformat()
        with mock.patch.object(bump, "run") as run:
            bump.arm_auto_merge(row, [], "o/r", {"sha": "a" * 40, "date": now})
            run.assert_called_once()

    def test_a_minor_move_below_one_is_armed(self) -> None:
        row = {"pr": 9, "tagCooldown": 0}
        rows = [{"current": "0.24.2", "target": "0.25.0"}]
        now = dt.datetime.now(dt.UTC).isoformat()
        with mock.patch.object(bump, "run") as run:
            bump.arm_auto_merge(row, rows, "o/r", {"sha": "a" * 40, "date": now})
            run.assert_called_once()
            self.assertIn("--auto", run.call_args.args[0])
        self.assertTrue(row["autoMerge"])


class LineAndFormatTest(unittest.TestCase):
    def test_line_keeps_releases_inside_the_pin_line(self) -> None:
        rels = [release("7.0.0", 30), release("6.1.0", 30), release("6.0.9", 30)]
        major = bump.select(rels, "6.0.3", POLICY, {**THIRD, "line": "major"}, NOW)
        self.assertEqual(major.chosen.version, "6.1.0")
        minor = bump.select(rels, "6.0.3", POLICY, {**THIRD, "line": "minor"}, NOW)
        self.assertEqual(minor.chosen.version, "6.0.9")
        free = bump.select(rels, "6.0.3", POLICY, THIRD, NOW)
        self.assertEqual(free.chosen.version, "7.0.0")

    def test_pinned_version_reads_the_format(self) -> None:
        tool = {"format": "pyright[nodejs]=={version}"}
        self.assertEqual(
            bump.pinned_version(tool, "pyright[nodejs]==1.1.411"), "1.1.411"
        )
        npm = {"format": "@upstash/context7-mcp@{version}"}
        self.assertEqual(
            bump.pinned_version(npm, "@upstash/context7-mcp@4.1.1"), "4.1.1"
        )
        self.assertEqual(bump.pinned_version({}, "3.14.8"), "3.14.8")
        with self.assertRaises(bump.BumpError):
            bump.pinned_version(tool, "ruff==0.17.0")

    def test_locate_line_sequence_item_and_whole_value(self) -> None:
        text = "uv:\n  dev:\n    - ruff==0.17.0\n    - mypy==2.3.1\n"
        path = '.uv.dev[] | select(test("^ruff=="))'
        self.assertEqual(bump.locate_line(text, path, "ruff==0.17.0", 1), 3)
        mods = 'm:\n  - name: a\n    version: "0.11.0"\n  - name: b\n    version: "1.1.0"\n'
        path = '.m[] | select(.name == "b") | .version'
        self.assertEqual(bump.locate_line(mods, path, "1.1.0", 1), 5)


class GroupTest(unittest.TestCase):
    TOOLS: ClassVar[dict[str, dict[str, str]]] = {
        "a": {"group": "g"},
        "b": {},
        "c": {"group": "g"},
    }

    def test_group_units(self) -> None:
        self.assertEqual(bump.group_units(self.TOOLS), {"g": ["a", "c"], "b": ["b"]})

    def test_selected_tools_takes_a_group_name(self) -> None:
        policy = {"tools": self.TOOLS}
        self.assertEqual(list(bump.selected_tools(policy, "g")), ["a", "c"])
        self.assertEqual(list(bump.selected_tools(policy, "b,a")), ["a", "b"])
        with self.assertRaises(SystemExit):
            bump.selected_tools(policy, "nope")

    def test_targets_marker(self) -> None:
        rows = [{"tool": "a", "target": "1.1"}, {"tool": "c", "target": "2.0"}]
        self.assertEqual(bump.targets_marker(rows), "a=1.1,c=2.0")
        body = f"x\n<!-- version-bump-targets: {bump.targets_marker(rows)} -->\n"
        self.assertEqual(bump.TARGETS_MARKER.search(body).group(1), "a=1.1,c=2.0")


class RegistryParseTest(unittest.TestCase):
    def test_pypi_dates_by_first_live_upload(self) -> None:
        doc = {
            "releases": {
                "1.0.0": [
                    {"upload_time_iso_8601": "2026-10-02T00:00:00Z", "yanked": False},
                    {"upload_time_iso_8601": "2026-10-01T00:00:00Z", "yanked": False},
                ],
                "1.1.0": [
                    {"upload_time_iso_8601": "2026-10-03T00:00:00Z", "yanked": True}
                ],
                "1.2.0rc1": [{"upload_time_iso_8601": "2026-10-04T00:00:00Z"}],
                "1.3.0": [],
            }
        }
        rels = bump.pypi_releases(doc)
        self.assertEqual([r.version for r in rels], ["1.0.0"])
        self.assertEqual(rels[0].date, dt.datetime(2026, 10, 1, tzinfo=dt.UTC))

    def test_goproxy_case_encodes_upper_case(self) -> None:
        self.assertEqual(
            bump.goproxy_path("github.com/BurntSushi/toml"),
            "github.com/!burnt!sushi/toml",
        )

    def test_goproxy_keeps_release_tags_only(self) -> None:
        rels = bump.goproxy_versions(
            "v1.2.0\nv1.3.0-rc.1\nv2.0.0+incompatible\nv1.10.0\n"
        )
        self.assertEqual(
            [(r.version, r.tag) for r in rels],
            [("1.2.0", "v1.2.0"), ("1.10.0", "v1.10.0")],
        )

    def test_nuget_drops_unlisted_and_prerelease(self) -> None:
        def leaf(version: str, listed: bool = True) -> dict[str, Any]:
            return {
                "packageContent": f"https://example.test/{version}.nupkg",
                "catalogEntry": {
                    "@id": f"https://example.test/{version}.json",
                    "version": version,
                    "listed": listed,
                    "published": "2026-10-25T17:07:30.2+00:00",
                },
            }

        pages = [
            {"items": [leaf("10.0.13"), leaf("10.0.14", listed=False)]},
            {"items": [leaf("11.0.0-rc.1")]},
        ]
        rels = bump.nuget_releases(pages)
        self.assertEqual([r.version for r in rels], ["10.0.13"])
        self.assertEqual(rels[0].meta["nupkg"], "https://example.test/10.0.13.nupkg")
        self.assertEqual(rels[0].date.year, 2026)

    def test_npm_drops_deprecated_and_undated(self) -> None:
        doc: dict[str, Any] = {
            "time": {
                "1.0.0": "2026-10-01T00:00:00.000Z",
                "1.1.0": "2026-10-02T00:00:00Z",
            },
            "versions": {
                "1.0.0": {"dist": {}},
                "1.1.0": {"deprecated": "broken"},
                "1.2.0": {},
                "2.0.0-beta.1": {},
            },
        }
        self.assertEqual([r.version for r in bump.npm_releases(doc)], ["1.0.0"])

    def test_psgallery_skips_prerelease_and_unlisted(self) -> None:
        def entry(version: str, published: str, pre: str = "false") -> str:
            return (
                "<entry><m:properties>"
                f"<d:Version>{version}</d:Version><d:NormalizedVersion>{version}</d:NormalizedVersion>"
                f"<d:IsPrerelease>{pre}</d:IsPrerelease><d:Published>{published}</d:Published>"
                "<d:PackageHash>aGFzaA==</d:PackageHash><d:PackageHashAlgorithm>SHA512</d:PackageHashAlgorithm>"
                "</m:properties></entry>"
            )

        ns = "http://schemas.microsoft.com/ado/2007/08/dataservices"
        xml = "".join(
            [
                f'<feed xmlns="http://www.w3.org/2005/Atom" xmlns:d="{ns}" xmlns:m="{ns}/metadata">',
                entry("6.2.0", "2026-09-09T19:41:50.16"),
                entry("6.3.0-beta1", "2026-10-01T00:00:00", pre="true"),
                entry("6.1.0", "1900-01-01T00:00:00"),
                '<link rel="next" href="https://example.test/page2" /></feed>',
            ]
        )
        rels, nxt = bump.parse_psgallery(xml)
        self.assertEqual([r.version for r in rels], ["6.2.0"])
        self.assertEqual(rels[0].meta, {"hash": "aGFzaA==", "algo": "SHA512"})
        self.assertEqual(rels[0].date.tzinfo, dt.UTC)
        self.assertEqual(nxt, "https://example.test/page2")

    def test_uv_cpython_builds_counts_hashed_stable_builds(self) -> None:
        def build(
            name: str, minor: int, patch: int, pre: str, sha256: str | None
        ) -> dict[str, Any]:
            return {
                "name": name,
                "major": 3,
                "minor": minor,
                "patch": patch,
                "prerelease": pre,
                "sha256": sha256,
            }

        meta = {
            "a": build("cpython", 14, 10, "", "a" * 64),
            "b": build("cpython", 14, 10, "", "b" * 64),
            "c": build("cpython", 15, 0, "a1", "c" * 64),
            "d": build("pypy", 11, 13, "", "d" * 64),
            "e": build("cpython", 13, 18, "", None),
        }
        self.assertEqual(bump.uv_cpython_builds(meta), {"3.14.10": 2})


class RegistryIntegrityTest(unittest.TestCase):
    def test_nupkg_hash(self) -> None:
        data = b"nupkg bytes"
        good = base64.b64encode(hashlib.sha512(data).digest()).decode()
        self.assertTrue(bump.nupkg_hash_matches(data, good, "SHA512"))
        self.assertFalse(bump.nupkg_hash_matches(b"other", good, "SHA512"))

    def test_zip_member_digest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "f.zip"
            with zipfile.ZipFile(archive, "w") as zf:
                zf.writestr("dir/font.ttf", b"glyphs")
            self.assertEqual(
                bump.zip_member_digest(archive, "dir/font.ttf", "sha256"),
                hashlib.sha256(b"glyphs").hexdigest(),
            )
            with self.assertRaises(bump.BumpError):
                bump.zip_member_digest(archive, "missing.ttf", "sha256")

    @unittest.skipUnless(shutil.which("openssl"), "needs openssl")
    def test_npm_signature_checked_against_committed_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            key, msg, sig = work / "k.pem", work / "m", work / "s.der"
            ec = ["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout"]
            bump.run([*ec, "-out", str(key)])
            pem = bump.run(["openssl", "ec", "-in", str(key), "-pubout"])
            spki = "".join(ln for ln in pem.splitlines() if not ln.startswith("-----"))
            integrity = (
                "sha512-" + base64.b64encode(hashlib.sha512(b"tgz").digest()).decode()
            )
            msg.write_bytes(bump.npm_signed_message("pkg", "1.0.0", integrity))
            bump.run(
                [
                    "openssl",
                    "dgst",
                    "-sha256",
                    "-sign",
                    str(key),
                    "-out",
                    str(sig),
                    str(msg),
                ]
            )
            policy = {"npmRegistryKeys": {"k1": spki}}
            dist = {
                "integrity": integrity,
                "signatures": [
                    {"keyid": "k1", "sig": base64.b64encode(sig.read_bytes()).decode()}
                ],
            }
            rel = bump.Release("1.0.0", "1.0.0", NOW, {"dist": dist})
            verifier = bump.Verifier({"source": {}}, rel, work, policy)
            self.assertIn(
                "registry signature verified against k1", verifier.npm_note("pkg", rel)
            )
            other = bump.Release("1.0.1", "1.0.1", NOW, {"dist": dist})
            with self.assertRaises(bump.BumpError):
                verifier.npm_note("pkg", other)
            unknown = {"dist": {**dist, "signatures": [{"keyid": "k2", "sig": "AA=="}]}}
            with self.assertRaises(bump.BumpError):
                verifier.npm_note("pkg", bump.Release("1.0.0", "1.0.0", NOW, unknown))


class LineCapTest(unittest.TestCase):
    def test_reports_the_newest_release_outside_the_line(self) -> None:
        rels = [release("7.7.0", 30), release("7.6.7", 30)]
        tool = {**THIRD, "line": "minor"}
        sel = bump.select(rels, "7.6.6", POLICY, tool, NOW)
        self.assertEqual(sel.chosen.version, "7.6.7")
        self.assertEqual(sel.beyond_line.version, "7.7.0")
        only = bump.select([release("7.7.0", 30)], "7.6.6", POLICY, tool, NOW)
        self.assertIsNone(only.chosen)
        self.assertEqual(only.beyond_line.version, "7.7.0")
        self.assertIsNone(bump.select(rels, "7.6.6", POLICY, THIRD, NOW).beyond_line)


class RegexPinTest(unittest.TestCase):
    PSD1 = "@{\n    Version = '0.1.36'\n    Msi = @{ Sha256 = 'abc' }\n}\n"

    def test_reads_value_and_line(self) -> None:
        self.assertEqual(
            bump.regex_pin(self.PSD1, r"^\s*Version\s*=\s*'([^']+)'"), ("0.1.36", 2)
        )

    def test_requires_one_group_and_one_line(self) -> None:
        with self.assertRaises(bump.BumpError):
            bump.regex_pin(self.PSD1, r"=\s*'([^']+)'")
        with self.assertRaises(bump.BumpError):
            bump.regex_pin(self.PSD1, r"Version")

    def test_two_edits_on_one_line_and_a_second_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            a, b = Path(tmp, "a.psd1"), Path(tmp, "b.yaml")
            a.write_text("Version = '1.0.0'\n", encoding="utf-8")
            b.write_text("image: x:1.0.0@sha256:aaa\n", encoding="utf-8")
            bump.rewrite(
                [
                    {"file": str(a), "old": "1.0.0", "new": "2.0.0", "line": 1},
                    {"file": str(b), "old": "1.0.0", "new": "2.0.0", "line": 1},
                    {"file": str(b), "old": "aaa", "new": "bbb", "line": 1},
                ]
            )
            self.assertEqual(a.read_text(encoding="utf-8"), "Version = '2.0.0'\n")
            self.assertEqual(
                b.read_text(encoding="utf-8"), "image: x:2.0.0@sha256:bbb\n"
            )


class OciTest(unittest.TestCase):
    OK = "HTTP/2 200\r\nDocker-Content-Digest: sha256:" + "a" * 64 + "\r\n\r\n"
    CHALLENGE = (
        "HTTP/2 401\r\n"
        'www-authenticate: Bearer realm="https://auth.example/token",'
        'service="registry.example",scope="repository:o/i:pull"\r\n\r\n'
    )

    def test_digest_without_auth(self) -> None:
        with mock.patch.object(bump, "run", return_value=self.OK) as run:
            digest = bump.oci_digest("mcr.microsoft.com/dotnet/x", "1.0.0")
        self.assertEqual(digest, "sha256:" + "a" * 64)
        self.assertEqual(
            run.call_args.args[0][-1],
            "https://mcr.microsoft.com/v2/dotnet/x/manifests/1.0.0",
        )

    def test_bearer_flow_and_missing_tag(self) -> None:
        with (
            mock.patch.object(
                bump, "run", side_effect=[self.CHALLENGE, self.OK]
            ) as run,
            mock.patch.object(bump, "http_json", return_value={"token": "t"}) as tok,
        ):
            digest = bump.oci_digest("registry.example/o/i", "1.0.0")
        self.assertEqual(digest, "sha256:" + "a" * 64)
        self.assertEqual(
            tok.call_args.args[0],
            "https://auth.example/token?service=registry.example&scope=repository%3Ao%2Fi%3Apull",
        )
        self.assertIn("Authorization: Bearer t", run.call_args.args[0])
        missing = "HTTP/2 404\r\n\r\n"
        with mock.patch.object(bump, "run", return_value=missing):
            self.assertIsNone(bump.oci_digest("registry.example/o/i", "1.0.0"))

    def test_with_image_drops_only_untagged_releases_above_the_pin(self) -> None:
        rels = [release("13.6.4", 5), release("13.6.3", 6), release("13.4.2", 90)]
        tagged = {"13.6.4": "sha256:" + "a" * 64}
        with mock.patch.object(
            bump, "oci_digest", side_effect=lambda _, v: tagged.get(v)
        ):
            kept = bump.with_image({"requireImage": "h/r"}, rels, "13.4.2")
        self.assertEqual([r.version for r in kept], ["13.6.4", "13.4.2"])


class PublisherChecksTest(unittest.TestCase):
    def verifier(self, verify: dict[str, Any], work: Path) -> Any:
        rel = bump.Release("1.2.0", "v1.2.0", NOW)
        tool = {"source": {"repo": "o/r"}, "verify": verify}
        return bump.Verifier(tool, rel, work, {"_dir": work})

    def test_manifest_value_requires_checksum_match(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "m.json").write_text('{"a": {"b": "x"}}', encoding="utf-8")
            good = hashlib.sha256((work / "m.json").read_bytes()).hexdigest()
            spec = {"manifest": {"asset": "m.json"}}
            v = self.verifier(spec, work)
            v.assets["m.json"] = work / "m.json"
            with mock.patch.object(v, "checksums", return_value={"m.json": [good]}):
                self.assertEqual(v.manifest_value(".a.b"), "x")
                with self.assertRaises(bump.BumpError):
                    v.manifest_value(".a.missing")
            bad = self.verifier(spec, work)
            bad.assets["m.json"] = work / "m.json"
            with (
                mock.patch.object(
                    bad, "checksums", return_value={"m.json": ["0" * 64]}
                ),
                self.assertRaises(bump.BumpError),
            ):
                bad.manifest_value(".a.b")

    def test_attestation_verifies_every_subject_with_the_signer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            spec = {
                "repo": "o/r",
                "signerWorkflow": "o/r/.github/workflows/rel.yml",
                "assets": ["a-{version}.zip"],
                "sourceDigest": ".source.sha",
                "oci": {"image": ".image", "digest": ".digest"},
            }
            v = self.verifier({}, work)
            v.assets["a-1.2.0.zip"] = work / "a-1.2.0.zip"
            v.manifest = {
                "source": {"sha": "cafe"},
                "image": "ghcr.io/o/r",
                "digest": "sha256:d",
            }
            with mock.patch.object(bump, "run") as run:
                v.attestation(spec)
            calls = [c.args[0] for c in run.call_args_list]
            self.assertEqual(
                [c[3] for c in calls],
                [str(work / "a-1.2.0.zip"), "oci://ghcr.io/o/r@sha256:d"],
            )
            for call in calls:
                self.assertEqual(call[:3], ["gh", "attestation", "verify"])
                self.assertIn("--deny-self-hosted-runners", call)
                self.assertEqual(
                    call[call.index("--source-ref") + 1], "refs/tags/v1.2.0"
                )
                self.assertEqual(call[call.index("--signer-digest") + 1], "cafe")

    def run_authenticode(
        self,
        stdout: str,
        returncode: int,
        digest: str | None = None,
        ca_hash: str | None = None,
    ) -> Any:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            msi = work / "p-1.2.0.msi"
            msi.write_bytes(b"msi")
            real = digest or hashlib.sha256(b"msi").hexdigest()
            spec = {
                "asset": "p-{version}.msi",
                "caUrl": "https://ca.example/root.crt",
                "caSha256": ca_hash or hashlib.sha256(b"der").hexdigest(),
                "subject": "/O=Example/CN=Example",
            }

            def fake_fetch(_url: str, dest: Path) -> Path:
                dest.write_bytes(b"der")
                return dest

            v = self.verifier({"checksums": {"asset": "h"}}, work)
            v.assets["p-1.2.0.msi"] = msi
            proc = mock.Mock(stdout=stdout, returncode=returncode)
            with (
                mock.patch.object(bump, "run_raw", return_value=proc),
                mock.patch.object(bump, "fetch", side_effect=fake_fetch),
                mock.patch.object(bump, "run"),
                mock.patch.object(v, "checksums", return_value={"p-1.2.0.msi": [real]}),
            ):
                v.authenticode(spec)
            return v.notes

    GOOD = (
        "Signer's certificate:\n\t------\n\tSigner #0:\n\t\tSubject: /O=Example/CN=Example\n"
        "Signature verification: ok\n\nNumber of verified signatures: 1\nSucceeded\n"
    )

    def test_authenticode_accepts_the_pinned_publisher(self) -> None:
        self.assertIn(
            "Authenticode signer checked: /O=Example/CN=Example",
            self.run_authenticode(self.GOOD, 0),
        )

    def test_authenticode_refuses_failures(self) -> None:
        cases = {
            "nonzero exit": (self.GOOD, 1),
            "wrong signer": (self.GOOD.replace("CN=Example", "CN=Mallory", 1), 0),
            "signature not ok": (self.GOOD.replace("verification: ok", "failed"), 0),
            "two signatures": (self.GOOD.replace("signatures: 1", "signatures: 2"), 0),
        }
        for label, (stdout, code) in cases.items():
            with self.subTest(label), self.assertRaises(bump.BumpError):
                self.run_authenticode(stdout, code)

    def test_authenticode_refuses_an_unpinned_root(self) -> None:
        with self.assertRaises(bump.BumpError):
            self.run_authenticode(self.GOOD, 0, ca_hash="0" * 64)

    def test_authenticode_refuses_bytes_the_checksums_do_not_list(self) -> None:
        with self.assertRaises(bump.BumpError):
            self.run_authenticode(self.GOOD, 0, digest="0" * 64)


class ManifestPatternTest(unittest.TestCase):
    def digest(self, spec: dict[str, str], value: str) -> str:
        rel = bump.Release("1.2.0", "v1.2.0", NOW)
        v = bump.Verifier({"source": {}}, rel, Path("/x"), {})
        with mock.patch.object(v, "manifest_value", return_value=value):
            return v.digest(spec, "1.2.0")

    def test_value_must_fully_match_a_declared_pattern(self) -> None:
        spec = {"manifest": ".a", "pattern": "[0-9a-f]{4}"}
        self.assertEqual(self.digest(spec, "abcd"), "abcd")
        for bad in ("abcd\ninjected", "abc", "`abcd`"):
            with self.subTest(bad), self.assertRaises(bump.BumpError):
                self.digest(spec, bad)

    def test_pattern_is_required(self) -> None:
        with self.assertRaises(bump.BumpError):
            self.digest({"manifest": ".a"}, "abcd")


class BaseBranchTest(unittest.TestCase):
    def test_checkout_ahead_of_the_default_branch_is_refused(self) -> None:
        with (
            mock.patch.object(bump, "run", side_effect=["trunk\n", "2\n"]),
            self.assertRaises(SystemExit),
        ):
            bump.checked_out_default_branch("o/r", "abc")

    def test_behind_or_equal_returns_the_default_branch(self) -> None:
        with mock.patch.object(bump, "run", side_effect=["trunk\n", "0\n"]) as run:
            self.assertEqual(bump.checked_out_default_branch("o/r", "abc"), "trunk")
        self.assertIn("repos/o/r/compare/trunk...abc", run.call_args.args[0])


class ToolIsolationTest(unittest.TestCase):
    def test_an_unexpected_exception_fails_only_that_tool(self) -> None:
        tools = {"a": {"class": "own", "file": "f"}, "b": {"class": "own", "file": "f"}}
        policy = {"tools": tools}

        def resolve(row: dict[str, Any], *_: Any) -> None:
            if row["tool"] == "a":
                raise KeyError("realm")
            row["outcome"] = "current"

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "resolve_tool", side_effect=resolve),
            mock.patch.object(bump, "bot_prs", return_value=[]),
        ):
            _, rows = bump.prepare_bump("a", ["a"], tools, policy, NOW, Path(tmp), True)
            self.assertEqual(rows[0]["outcome"], "failed")
            self.assertEqual(rows[0]["detail"], "KeyError: 'realm'")
            _, rows = bump.prepare_bump("b", ["b"], tools, policy, NOW, Path(tmp), True)
            self.assertEqual(rows[0]["outcome"], "current")


class MajorSplitTest(unittest.TestCase):
    """A group's major moves get their own bump; patch and minor moves stay grouped."""

    MOVES: ClassVar[dict[str, tuple[str, str]]] = {
        "a": ("1.2.0", "2.0.0"),
        "b": ("1.2.0", "1.3.0"),
        "z": ("0.4.0", "0.5.0"),
    }

    def run_group(
        self,
        names: list[str],
        moves: dict[str, tuple[str, str] | None],
        taken: tuple[str, ...] = (),
        stale: dict[str, list[dict[str, Any]]] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        tools = {n: {"class": "third-party", "file": "f"} for n in names}

        def resolve(row: dict[str, Any], *_: Any) -> list[dict[str, Any]] | None:
            move = moves[row["tool"]]
            if move is None:
                row["current"], row["outcome"] = "1.0.0", "current"
                return None
            row["current"], row["target"] = move
            return [{"path": row["tool"], "old": move[0], "new": move[1]}]

        def prs(branch: str) -> list[dict[str, Any]]:
            return (stale or {}).get(branch, [])

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "resolve_tool", side_effect=resolve),
            mock.patch.object(bump, "bot_prs", side_effect=prs),
        ):
            return bump.prepare_bump(
                "g", names, tools, {"tools": tools}, NOW, Path(tmp), True, taken
            )

    def test_major_and_minor_become_two_bumps(self) -> None:
        bumps, rows = self.run_group(["a", "b"], {"a": self.MOVES["a"], "b": self.MOVES["b"]})
        by_name = {b["name"]: b for b in bumps}
        self.assertEqual(by_name["a"]["branch"], "version-bump/a")
        self.assertEqual(by_name["g"]["branch"], "version-bump/g")
        self.assertEqual({r["tool"]: r["bump"] for r in rows}, {"a": "a", "b": "g"})
        self.assertIn("a=2.0.0", by_name["a"]["targets"])
        self.assertNotIn("a=", by_name["g"]["targets"])
        self.assertNotIn("b=", by_name["a"]["targets"])

    def test_a_zero_major_minor_counts_as_major(self) -> None:
        bumps, _ = self.run_group(["z", "b"], {"z": self.MOVES["z"], "b": self.MOVES["b"]})
        self.assertIn("z", {b["name"] for b in bumps})

    def test_only_majors_leave_no_group_bump_to_publish(self) -> None:
        bumps, _ = self.run_group(["a", "b"], {"a": self.MOVES["a"], "b": None})
        group = next(b for b in bumps if b["name"] == "g")
        self.assertEqual(group["outcome"], "none")

    def test_a_group_pr_left_with_only_split_majors_is_closed(self) -> None:
        bumps, _ = self.run_group(
            ["a", "b"],
            {"a": self.MOVES["a"], "b": None},
            stale={"version-bump/g": [{"number": 9}]},
        )
        group = next(b for b in bumps if b["name"] == "g")
        self.assertEqual(group["stalePr"], 9)
        self.assertIn("a", {b["name"] for b in bumps})

    def test_a_minor_move_closes_the_tools_old_major_pr(self) -> None:
        bumps, rows = self.run_group(
            ["a", "b"],
            {"a": ("1.2.0", "1.3.0"), "b": self.MOVES["b"]},
            stale={"version-bump/a": [{"number": 5}]},
        )
        own = next(b for b in bumps if b["name"] == "a")
        self.assertEqual(own["stalePr"], 5)
        self.assertEqual({r["tool"]: r["bump"] for r in rows}, {"a": "g", "b": "g"})

    def test_a_tool_named_like_another_unit_stays_in_the_group(self) -> None:
        bumps, rows = self.run_group(
            ["a", "b"], {"a": self.MOVES["a"], "b": self.MOVES["b"]}, ("a",)
        )
        self.assertEqual([b["name"] for b in bumps], ["g"])
        self.assertEqual({r["bump"] for r in rows}, {"g"})

    def test_a_current_tool_closes_its_own_stale_major_pr(self) -> None:
        bumps, _ = self.run_group(
            ["a", "b"],
            {"a": None, "b": self.MOVES["b"]},
            stale={"version-bump/a": [{"number": 7}]},
        )
        own = next(b for b in bumps if b["name"] == "a")
        self.assertEqual(own["stalePr"], 7)
        self.assertEqual(own["outcome"], "dry-run")

    def test_a_single_tool_unit_is_never_split(self) -> None:
        bumps, rows = self.run_group(["a"], {"a": self.MOVES["a"]})
        self.assertEqual([b["name"] for b in bumps], ["g"])
        self.assertEqual(rows[0]["bump"], "g")


class LineEndingsTest(unittest.TestCase):
    def test_rewrite_keeps_crlf(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp, "a.psd1")
            f.write_bytes(b"Version = '1.0.0'\r\nOther = 'x'\r\n")
            bump.rewrite([{"file": str(f), "old": "1.0.0", "new": "2.0.0", "line": 1}])
            self.assertEqual(f.read_bytes(), b"Version = '2.0.0'\r\nOther = 'x'\r\n")


class HookTest(unittest.TestCase):
    def test_after_bump_receives_the_ready_tools(self) -> None:
        ready = [({"tool": "a", "target": "1.1"}, {"file": "f"}, [])]
        with mock.patch.object(bump, "run") as run:
            bump.run_hooks({"afterBump": [["bash", "hook.sh"]]}, ready)
        args = run.call_args
        self.assertEqual(args.args[0], ["bash", "hook.sh"])
        self.assertEqual(
            json.loads(args.kwargs["env"]["VERSION_BUMP_READY"]),
            [{"name": "a", "version": "1.1", "tool": {"file": "f"}}],
        )

    def test_no_hooks_is_a_no_op(self) -> None:
        with mock.patch.object(bump, "run") as run:
            bump.run_hooks({}, [])
        run.assert_not_called()


class StandardsCooldownTest(unittest.TestCase):
    """cooldownDays come from the policy file, else the standards dependabot-policy.

    The standards policy is read only from the standards repository the repository's
    docs/conventions/source-control.yaml names; a synced copy is never read.
    """

    STANDARDS = {
        "schemaVersion": 2,
        "cooldownMinimumDays": 3,
        "cooldownDays": {"own": 0, "patch": 3, "minor": 3, "major": 7},
    }
    SYNCED_COPY = Path(".github/standards/dependabot-policy/policy.json")
    NAMES_STANDARDS = "standards_repository: melodic-software/standards\n"

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        cwd = Path.cwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, cwd)
        self.yaml = self.root / "policy.yaml"
        self.write(bump.SOURCE_CONTROL, self.NAMES_STANDARDS)
        self.standards = self.root / "standards"
        self.standards_policy = self.standards / bump.STANDARDS_DEPENDABOT_POLICY
        self.standards_policy.parent.mkdir(parents=True)

    def write(self, relative: Path, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def load_with_checkout(self, yaml_doc: dict[str, Any]) -> tuple[dict[str, Any], mock.Mock]:
        with (
            mock.patch.object(bump, "yq_json", return_value=yaml_doc),
            mock.patch.object(
                bump, "standards_checkout", return_value=self.standards
            ) as checkout,
        ):
            return bump.load_policy(self.yaml), checkout

    def load(self, yaml_doc: dict[str, Any]) -> dict[str, Any]:
        return self.load_with_checkout(yaml_doc)[0]

    def test_policy_without_cooldown_takes_the_standards_classes(self) -> None:
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(
            policy["cooldownDays"], {"own": 0, "patch": 3, "minor": 3, "major": 7}
        )
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "2.0.0"), 7)
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "1.0.1"), 3)

    def test_policy_cooldown_wins_over_the_standards_policy(self) -> None:
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        own = {"own": 1, "patch": 2, "minor": 4, "major": 9}
        policy = self.load({"cooldownDays": own, "tools": {}})
        self.assertEqual(policy["cooldownDays"], own)
        self.assertEqual(bump.cooldown_days(policy, THIRD, "1.0.0", "2.0.0"), 9)

    def test_policy_cooldown_needs_no_standards_policy(self) -> None:
        own = {"own": 0, "patch": 3, "minor": 3, "major": 7}
        self.assertEqual(self.load({"cooldownDays": own})["cooldownDays"], own)

    def test_neither_source_fails_naming_both_paths(self) -> None:
        with self.assertRaises(SystemExit) as raised:
            self.load({"tools": {}})
        self.assertIn(str(self.yaml), str(raised.exception))
        self.assertIn(str(self.standards_policy), str(raised.exception))

    def test_standards_policy_missing_a_class_fails(self) -> None:
        self.standards_policy.write_text(
            json.dumps({"cooldownDays": {"own": 0, "patch": 3, "minor": 3}}),
            encoding="utf-8",
        )
        with self.assertRaisesRegex(SystemExit, "own, patch, minor, major"):
            self.load({"tools": {}})

    def test_standards_policy_with_a_non_integer_class_fails(self) -> None:
        days = {"own": False, "patch": 3, "minor": 3, "major": 7}
        self.standards_policy.write_text(json.dumps({"cooldownDays": days}), encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "non-negative integer"):
            self.load({"tools": {}})

    def test_standards_policy_that_is_not_json_fails(self) -> None:
        self.standards_policy.write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "not valid JSON"):
            self.load({"tools": {}})

    def test_a_leftover_synced_copy_is_ignored_in_favor_of_standards(self) -> None:
        self.write(
            self.SYNCED_COPY,
            json.dumps({"cooldownDays": {"own": 1, "patch": 2, "minor": 4, "major": 8}}),
        )
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        policy, checkout = self.load_with_checkout({"tools": {}})
        checkout.assert_called_once_with()
        self.assertEqual(policy["cooldownDays"], self.STANDARDS["cooldownDays"])

    def test_policy_cooldown_reads_no_standards(self) -> None:
        own = {"own": 0, "patch": 3, "minor": 3, "major": 7}
        policy, checkout = self.load_with_checkout({"cooldownDays": own})
        checkout.assert_not_called()
        self.assertEqual(policy["cooldownDays"], own)

    def test_naming_no_standards_repository_fails_closed(self) -> None:
        self.write(self.SYNCED_COPY, json.dumps(self.STANDARDS))
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        for label, source_control, shown in [
            ("no source-control.yaml", None, "no standards_repository"),
            ("no key", "convention: conventional\n", "no standards_repository"),
            ("another repository", "standards_repository: other/standards\n", "other/standards"),
        ]:
            with self.subTest(label):
                (self.root / bump.SOURCE_CONTROL).unlink(missing_ok=True)
                if source_control is not None:
                    self.write(bump.SOURCE_CONTROL, source_control)
                with (
                    mock.patch.object(bump, "yq_json", return_value={"tools": {}}),
                    mock.patch.object(bump, "standards_checkout") as checkout,
                    self.assertRaises(SystemExit) as raised,
                ):
                    bump.load_policy(self.yaml)
                checkout.assert_not_called()
                self.assertIn(
                    f"source-control.yaml names {shown}, not melodic-software/standards,"
                    " so no dependabot policy is read",
                    str(raised.exception),
                )

    def test_unreadable_standards_fails_closed(self) -> None:
        """The real download-standards read: a ref it cannot resolve fails the run."""
        self.write(self.SYNCED_COPY, json.dumps(self.STANDARDS))
        temp = self.root / "temp"
        temp.mkdir()
        env = {"RUNNER_TEMP": str(temp), "STANDARDS_REF": "bad..ref"}
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(bump, "yq_json", return_value={"tools": {}}),
            self.assertRaisesRegex(
                SystemExit, "the standards dependabot policy could not be read"
            ),
        ):
            bump.load_policy(self.yaml)

    def test_cpython_source_waits_the_standards_patch_cooldown(self) -> None:
        self.standards_policy.write_text(json.dumps(self.STANDARDS), encoding="utf-8")
        policy = self.load({"tools": {}})
        uv = {
            "draft": False,
            "prerelease": False,
            "published_at": (NOW - dt.timedelta(days=2)).isoformat(),
            "tag_name": "0.9.0",
        }
        with (
            mock.patch.object(bump, "gh_json", return_value=[uv]),
            self.assertRaisesRegex(bump.BumpError, "past the cooldown"),
        ):
            bump.cpython_releases(policy, NOW)


WINGET = SCRIPT.parent / "fixtures" / "winget"
JQ = {"type": "winget-pkgs", "package": "jqlang.jq"}
JQ_182 = bump.Release(
    "1.8.2",
    "1.8.2",
    dt.datetime(2026, 6, 20, 16, 0, 43, tzinfo=dt.UTC),
    {"path": "manifests/j/jqlang/jq/1.8.2"},
)
JQ_182_CDN = "https://cdn.winget.microsoft.com/cache/manifests/j/jqlang/jq/1.8.2/16cd"
JQ_181_CDN = "https://cdn.winget.microsoft.com/cache/manifests/j/jqlang/jq/1.8.1/16cd"
INDEX_SCHEMA = (
    "CREATE TABLE [metadata]([name] TEXT PRIMARY KEY NOT NULL, [value] TEXT NOT NULL)"
    " WITHOUT ROWID",
    "CREATE TABLE [ids](rowid INTEGER PRIMARY KEY, [id] TEXT NOT NULL)",
    "CREATE TABLE [versions](rowid INTEGER PRIMARY KEY, [version] TEXT NOT NULL)",
    "CREATE TABLE [pathparts](rowid INTEGER PRIMARY KEY, [parent] INT64,"
    " [pathpart] TEXT NOT NULL)",
    "CREATE TABLE [manifest](rowid INTEGER PRIMARY KEY, [id] INT64 NOT NULL,"
    " [name] INT64 NOT NULL, [moniker] INT64 NOT NULL, [version] INT64 NOT NULL,"
    " [channel] INT64 NOT NULL, [pathpart] INT64 NOT NULL, hash BLOB,"
    " arp_min_version INT64, arp_max_version INT64)",
)
MANIFEST_CHANGES = [
    {"field": "Installers", "old": "x64, x86", "new": "arm64, x64, x86"},
    {"field": "Installer count", "old": "2", "new": "3"},
]


def winget_fixture(name: str) -> Any:
    return json.loads((WINGET / name).read_text(encoding="utf-8"))


def winget_cdn(url: str) -> bytes:
    """The merged manifest recorded from the winget CDN URL, with the CRLF line endings the
    CDN serves; the repository stores it with LF."""
    path = WINGET / "cdn" / url.removeprefix(f"{bump.WINGET_CDN}/")
    if not path.exists():
        raise bump.BumpError(
            f"curl -fsSL failed (22): curl: (22) The requested URL returned error: 404 {url}"
        )
    return path.read_bytes().replace(b"\n", b"\r\n")


def winget_api(path: str) -> tuple[int, dict[str, str], str]:
    """Recorded winget-pkgs REST response: jq 1.8.2's folder commits."""
    if "path=manifests/j/jqlang/jq/1.8.2&" in path:
        return 200, {}, json.dumps(winget_fixture("commits-jqlang.jq-1.8.2.json"))
    raise AssertionError(f"unexpected API path {path}")


REAL_RUN_RAW = bump.run_raw
Response = tuple[int, dict[str, str], str]


def gh_include(respond: Any) -> Any:
    """A run_raw fake answering `gh api --include <path>` in gh's output shape: status line,
    headers, a blank line and the body on stdout, exit 1 on an error status. Every other
    command (yq) runs for real."""

    def run_raw(args: list[str], **kwargs: Any) -> Any:
        if args[:3] != ["gh", "api", "--include"]:
            return REAL_RUN_RAW(args, **kwargs)
        status, headers, body = respond(args[-1])
        head = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        stdout = f"HTTP/2.0 {status} Status\r\n{head}\r\n{body}"
        return mock.Mock(returncode=int(status >= 400), stdout=stdout, stderr="")

    return run_raw


def winget_index_fetch(
    url: str,
    dest: Path,
    written: int | None = None,
    hashes: dict[str, str] | None = None,
) -> Path:
    """The community source index, as source.msix, holding the rows recorded in index.json;
    `hashes` replaces the recorded SHA256 of a manifest path a test serves edited."""
    if url != bump.WINGET_INDEX:
        raise AssertionError(f"unexpected download {url}")
    recorded = winget_fixture("index.json")
    db = dest.with_name("fixture-index.db")
    con = sqlite3.connect(db)
    for create in INDEX_SCHEMA:
        con.execute(create)
    stamp = recorded["lastwritetime"] if written is None else written
    con.execute("INSERT INTO metadata VALUES ('lastwritetime', ?)", (str(stamp),))
    ids: dict[str, int] = {}
    parts: dict[tuple[int | None, str], int] = {}
    for n, (package, version, path, sha) in enumerate(recorded["manifests"], 1):
        if package not in ids:
            ids[package] = len(ids) + 1
            con.execute("INSERT INTO ids VALUES (?, ?)", (ids[package], package))
        con.execute("INSERT INTO versions VALUES (?, ?)", (n, version))
        parent: int | None = None
        for part in path.split("/"):
            if (parent, part) not in parts:
                parts[parent, part] = len(parts) + 1
                row = (parts[parent, part], parent, part)
                con.execute("INSERT INTO pathparts VALUES (?, ?, ?)", row)
            parent = parts[parent, part]
        con.execute(
            "INSERT INTO manifest VALUES (?, ?, 0, 0, ?, 0, ?, ?, NULL, NULL)",
            (n, ids[package], n, parent, bytes.fromhex((hashes or {}).get(path, sha))),
        )
    con.commit()
    con.close()
    with zipfile.ZipFile(dest, "w") as msix:
        msix.write(db, "Public/index.db")
    db.unlink()
    return dest


class WingetCase(unittest.TestCase):
    """Fresh per-run winget state, the index download faked and no real waiting."""

    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)
        bump.WINGET_DATES.clear()
        bump.winget_manifest.cache_clear()
        bump.winget_index.cache_clear()
        self.served: dict[str, bytes] = {}
        self.hashes: dict[str, str] = {}
        self.enterContext(mock.patch.object(bump, "THROTTLE", bump.Throttle()))
        self.fetch = self.enterContext(
            mock.patch.object(bump, "fetch", side_effect=self.cdn_fetch)
        )
        self.sleep = self.enterContext(mock.patch.object(bump.time, "sleep"))

    def cdn_fetch(self, url: str, dest: Path) -> Path:
        """The index or a manifest from the winget CDN, as a test serves or as recorded."""
        if url == bump.WINGET_INDEX:
            return winget_index_fetch(url, dest, hashes=self.hashes)
        path = url.removeprefix(f"{bump.WINGET_CDN}/")
        dest.write_bytes(self.served[path] if path in self.served else winget_cdn(url))
        return dest

    def serve(self, version: str, text: str) -> None:
        """Serve jq's manifest at `version` as `text`, the index recording its SHA256."""
        path = f"manifests/j/jqlang/jq/{version}/16cd"
        self.served[path] = text.encode("utf-8")
        self.hashes[path] = hashlib.sha256(self.served[path]).hexdigest()

    def recorded(self, version: str) -> str:
        return winget_cdn(f"{bump.WINGET_CDN}/manifests/j/jqlang/jq/{version}/16cd").decode()


class WingetSourceTest(WingetCase):
    """The winget-pkgs source on responses recorded from microsoft/winget-pkgs."""

    def test_package_folder_maps_id_dots_to_path_segments(self) -> None:
        self.assertEqual(bump.winget_dir("jqlang.jq"), "manifests/j/jqlang/jq")
        self.assertEqual(bump.winget_dir("7zip.7zip"), "manifests/7/7zip/7zip")
        self.assertEqual(
            bump.winget_dir("Microsoft.DotNet.SDK.11"),
            "manifests/m/Microsoft/DotNet/SDK/11",
        )

    def test_lists_each_indexed_version_undated_without_a_github_request(self) -> None:
        with mock.patch.object(bump, "gh_response") as gh:
            rels = bump.list_releases(JQ, POLICY, NOW)
        gh.assert_not_called()
        self.assertEqual(
            [r.version for r in rels],
            ["1.6", "1.7", "1.7.1", "1.8.0", "1.8.1", "1.8.2"],
        )
        self.assertEqual({r.date for r in rels}, {bump.UNDATED})
        self.assertEqual(rels[-1].meta, JQ_182.meta)

    def test_the_index_is_downloaded_once_per_run(self) -> None:
        tray = {"type": "winget-pkgs", "package": "5mdt.WinGoDarkTray"}
        with contextlib.redirect_stderr(io.StringIO()):
            bump.list_releases(JQ, POLICY, NOW)
            bump.list_releases(tray, POLICY, NOW)
        self.assertEqual(self.fetch.call_count, 1)

    def test_drops_a_non_numeric_version_and_logs_why(self) -> None:
        source = {"type": "winget-pkgs", "package": "5mdt.WinGoDarkTray"}
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rels = bump.list_releases(source, POLICY, NOW)
        self.assertEqual([r.version for r in rels], ["2.2.0", "2.3.0", "2.3.1"])
        logged = [json.loads(line) for line in err.getvalue().splitlines()]
        self.assertEqual(
            [(e["version"], e["reason"]) for e in logged],
            [("v2.0.0", "not dotted-numeric")],
        )

    def test_a_package_missing_from_the_index_fails(self) -> None:
        source = {"type": "winget-pkgs", "package": "No.Such.Package"}
        with self.assertRaisesRegex(bump.BumpError, "No.Such.Package is not in"):
            bump.list_releases(source, POLICY, NOW)

    def test_an_index_older_than_a_week_fails(self) -> None:
        written = int(NOW.timestamp()) - 8 * 86400

        def stale(url: str, dest: Path) -> Path:
            return winget_index_fetch(url, dest, written)

        self.fetch.side_effect = stale
        with self.assertRaisesRegex(bump.BumpError, "more than 7 days"):
            bump.list_releases(JQ, POLICY, NOW)

    def test_dates_a_version_by_its_folders_first_commit_once_per_folder(self) -> None:
        pin = bump.Release("1.8.1", "1.8.1", bump.UNDATED, {"path": "p"})
        new = bump.Release("1.8.2", "1.8.2", bump.UNDATED, JQ_182.meta)
        with mock.patch.object(bump, "gh_response", side_effect=winget_api) as gh:
            dated = bump.date_tags(JQ, [pin, new], "1.8.1")
            again = bump.date_tags(JQ, [pin, new], "1.8.1")
        gh.assert_called_once_with(
            "repos/microsoft/winget-pkgs/commits?path=manifests/j/jqlang/jq/1.8.2"
            "&sha=master&per_page=100&page=1"
        )
        self.assertEqual(dated[1].date, JQ_182.date, "the 'New version' commit, not the later edit")
        self.assertEqual(again[1].date, JQ_182.date)
        self.assertEqual(dated[0].date, bump.UNDATED, "the pin itself is not dated")
        self.assertIn("winget-pkgs", bump.AUTHOR_DATED)

    def test_a_full_commit_page_reads_the_next_for_the_first_commit(self) -> None:
        newer = {"commit": {"committer": {"date": "2026-08-01T00:00:00Z"}}}
        first = {"commit": {"committer": {"date": "2026-01-02T03:04:05Z"}}}
        new = bump.Release("1.8.2", "1.8.2", bump.UNDATED, JQ_182.meta)
        pages: list[Response] = [
            (200, {}, json.dumps([newer] * 100)),
            (200, {}, json.dumps([first])),
        ]
        with mock.patch.object(bump, "gh_response", side_effect=pages) as gh:
            dated = bump.date_tags(JQ, [new], "1.8.1")
        self.assertEqual(gh.call_count, 2)
        self.assertTrue(gh.call_args.args[0].endswith("&page=2"))
        self.assertEqual(dated[0].date, dt.datetime(2026, 1, 2, 3, 4, 5, tzinfo=dt.UTC))

    def test_release_url_is_the_version_folder(self) -> None:
        self.assertEqual(
            bump.release_url(JQ, JQ_182),
            "https://github.com/microsoft/winget-pkgs/tree/master/manifests/j/jqlang/jq/1.8.2",
        )

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_verify_records_every_installers_sha256(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v = bump.Verifier({"source": JQ}, JQ_182, Path(tmp), POLICY)
            v.registry()
        self.assertIn("winget-pkgs: 3 installers", v.verification())

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_verify_rejects_an_installer_without_a_sha256(self) -> None:
        unhashed = re.sub(r"(?m)^  InstallerSha256: 083B.*\n", "", self.recorded("1.8.2"))
        self.serve("1.8.2", unhashed)
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(bump.BumpError, "InstallerSha256"),
        ):
            bump.Verifier({"source": JQ}, JQ_182, Path(tmp), POLICY).registry()

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_a_manifest_whose_bytes_miss_the_index_sha256_is_rejected(self) -> None:
        path = "manifests/j/jqlang/jq/1.8.2/16cd"
        self.served[path] = self.recorded("1.8.2").replace("jq-windows", "jq-evil").encode()
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(
                bump.BumpError,
                "the source index records"
                " ba6772d4eb758301073250303826642046012af9120eac5a61d6a73055210c42",
            ),
        ):
            bump.Verifier({"source": JQ}, JQ_182, Path(tmp), POLICY).registry()

    def test_a_manifest_is_read_from_the_cdn_path_the_index_records(self) -> None:
        with mock.patch.object(bump, "run", return_value='{"ManifestType": "merged"}'):
            bump.winget_manifest("jqlang.jq", "1.8.2")
        self.assertEqual(self.fetch.call_args_list[-1].args[0], JQ_182_CDN)

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_an_added_installer_is_a_manifest_change(self) -> None:
        self.assertEqual(bump.winget_changes(JQ, "1.8.1", JQ_182), MANIFEST_CHANGES)
        self.assertEqual(bump.winget_changes(JQ, "1.8.2", JQ_182), [])

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_type_scope_host_and_publisher_changes_are_each_reported(self) -> None:
        self.serve(
            "1.8.2",
            self.recorded("1.8.2")
            .replace("InstallerType: portable", "InstallerType: zip\r\nScope: user")
            .replace("https://github.com/jqlang/jq/releases", "https://dl.example.org/jq")
            .replace("Publisher: jqlang", "Publisher: Someone Else"),
        )
        changes = bump.winget_changes(JQ, "1.8.1", JQ_182)
        self.assertEqual(
            changes,
            [
                {"field": "InstallerType", "old": "portable", "new": "zip"},
                {"field": "Scope", "old": "none", "new": "user"},
                {"field": "Installer URL host", "old": "github.com", "new": "dl.example.org"},
                {"field": "Publisher", "old": "jqlang", "new": "Someone Else"},
                *MANIFEST_CHANGES,
            ],
        )

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_installers_swapping_scopes_is_a_change_and_is_not_armed(self) -> None:
        def singleton(x64: str, arm64: str) -> str:
            return (
                "PackageIdentifier: jqlang.jq\nPublisher: jqlang\nInstallerType: msi\n"
                "ManifestType: singleton\nInstallers:\n"
                f"- Architecture: x64\n  Scope: {x64}\n  InstallerUrl: https://h.test/a.msi\n"
                f"- Architecture: arm64\n  Scope: {arm64}\n  InstallerUrl: https://h.test/b.msi\n"
            )

        self.serve("1.8.2", singleton("machine", "user"))
        self.serve("1.8.1", singleton("user", "machine"))
        changes = bump.winget_changes(JQ, "1.8.1", JQ_182)
        self.assertEqual(
            changes,
            [
                {
                    "field": "Scope",
                    "old": "arm64: machine, x64: user",
                    "new": "arm64: user, x64: machine",
                }
            ],
        )
        pin: dict[str, Any] = {"pr": 9, "tagCooldown": 0}
        row = {"current": "1.8.1", "target": "1.8.2", "manifestChanges": changes}
        now = dt.datetime.now(dt.UTC).isoformat()
        with (
            mock.patch.object(bump, "run") as run,
            mock.patch.object(bump, "run_raw", return_value=DISARMED),
        ):
            bump.arm_auto_merge(pin, [row], "o/r", {"sha": "a" * 40, "date": now})
        run.assert_not_called()
        self.assertFalse(pin["autoMerge"])

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_same_architecture_installers_reordered_is_no_change(self) -> None:
        user = "- Architecture: x64\n  Scope: user\n  InstallerUrl: https://h.test/a.exe\n"
        machine = (
            "- Architecture: x64\n  Scope: machine\n  InstallerType: msi\n"
            "  InstallerUrl: https://h.test/b.msi\n"
        )
        head = (
            "PackageIdentifier: jqlang.jq\nPublisher: jqlang\nInstallerType: exe\n"
            "ManifestType: singleton\nInstallers:\n"
        )

        self.serve("1.8.2", head + machine + user)
        self.serve("1.8.1", head + user + machine)
        self.assertEqual(bump.winget_changes(JQ, "1.8.1", JQ_182), [])

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_a_locked_version_gone_from_the_index_counts_as_changed(self) -> None:
        changes = bump.winget_changes(JQ, "1.5", JQ_182)
        self.assertEqual([c["field"] for c in changes], ["Manifest"])
        self.assertIn("1.5 unreadable: jqlang.jq 1.5 is not in", changes[0]["old"])

    @unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
    def test_resolving_a_winget_record_plans_its_edit_and_flags_the_change(self) -> None:
        tool = bump.expand_each({"w": {**EachTest.YAML, "where": {"updates": "lock"}}})[
            "w/jqlang.jq"
        ]
        row: dict[str, Any] = {"tool": "w/jqlang.jq"}
        before = bump.API_CALLS["rest"]
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "run_raw", side_effect=gh_include(winget_api)),
        ):
            edits = bump.resolve_tool(row, tool, POLICY, NOW, Path(tmp))
        self.assertEqual(
            bump.API_CALLS["rest"] - before,
            1,
            "one REST read: the one version above the pin",
        )
        self.assertEqual(
            sorted(c.args[0] for c in self.fetch.call_args_list),
            [JQ_181_CDN, JQ_182_CDN, bump.WINGET_INDEX],
            "the index and one CDN manifest per version read, none from GitHub",
        )
        self.assertEqual(row["outcome"], "resolved")
        self.assertEqual(
            row["edits"],
            [{"path": ".packages.windows.winget[0].version", "old": "1.8.1", "new": "1.8.2"}],
        )
        self.assertEqual(len(edits or []), 1)
        self.assertEqual(row["manifestChanges"], MANIFEST_CHANGES)

    def test_gh_api_calls_are_counted(self) -> None:
        before = bump.API_CALLS["rest"]
        with mock.patch.object(bump, "run", return_value="[]"):
            bump.gh_json("repos/o/r/tags")
            bump.gh_json("repos/o/r/tags")
        self.assertEqual(bump.API_CALLS["rest"] - before, 2)

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_a_record_at_the_newest_version_makes_no_github_request(self) -> None:
        tool = bump.expand_each({"w": {**EachTest.YAML, "where": {"updates": "lock"}}})[
            "w/jqlang.jq"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.yaml")
            pinned = Path(tool["file"]).read_text(encoding="utf-8")
            file.write_text(pinned.replace("1.8.1", "1.8.2"), encoding="utf-8")
            row: dict[str, Any] = {"tool": "w/jqlang.jq"}
            before = bump.API_CALLS["rest"]
            bump.resolve_tool(row, {**tool, "file": str(file)}, POLICY, NOW, Path(tmp))
        self.assertEqual(bump.API_CALLS["rest"] - before, 0)
        self.assertEqual(row["outcome"], "current")


def throttled(*responses: Response) -> Any:
    """gh api --include answers in order; the last one repeats."""
    queue = list(responses)

    def respond(_path: str) -> Response:
        return queue.pop(0) if len(queue) > 1 else queue[0]

    return gh_include(respond)


SECONDARY_LIMIT: Response = (
    429,
    {},
    '{"message":"gitmon refuses to schedule us: fail-fast:network"}',
)
COMMITS = "repos/microsoft/winget-pkgs/commits?path=manifests/j/jqlang/jq/1.8.2"


class WingetRateLimitTest(WingetCase):
    """winget-pkgs reads follow GitHub's REST best practices for rate limits."""

    def test_retry_after_is_waited_out_before_the_one_retry(self) -> None:
        limited = (429, {"Retry-After": "7"}, '{"message":"slow down"}')
        with mock.patch.object(
            bump, "run_raw", side_effect=throttled(limited, (200, {}, "[]"))
        ):
            self.assertEqual(bump.winget_rest(COMMITS), [])
        self.assertIn(mock.call(7.0), self.sleep.call_args_list)

    def test_an_exhausted_primary_limit_waits_until_its_reset(self) -> None:
        reset = {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1000090"}
        limited = (403, reset, '{"message":"API rate limit exceeded"}')
        with (
            mock.patch.object(
                bump, "run_raw", side_effect=throttled(limited, (200, {}, "[]"))
            ),
            mock.patch.object(bump.time, "time", return_value=1000000.0),
        ):
            bump.winget_rest(COMMITS)
        self.assertIn(mock.call(90.0), self.sleep.call_args_list)

    def test_a_limit_without_headers_waits_a_minute_then_doubles_then_defers(
        self,
    ) -> None:
        err = io.StringIO()
        with (
            mock.patch.object(
                bump, "run_raw", side_effect=throttled(SECONDARY_LIMIT)
            ) as gh,
            contextlib.redirect_stderr(err),
            self.assertRaisesRegex(bump.RateLimited, "HTTP 429"),
        ):
            bump.winget_rest(COMMITS)
        self.assertEqual(gh.call_count, 3, "the first request and two retries")
        waits = [c.args[0] for c in self.sleep.call_args_list if c.args[0] >= 60]
        self.assertEqual(waits, [60.0, 120.0])
        self.assertTrue(json.loads(err.getvalue().splitlines()[-1])["deferred"])

    def test_after_a_deferral_no_further_request_is_sent(self) -> None:
        with (
            mock.patch.object(
                bump, "run_raw", side_effect=throttled(SECONDARY_LIMIT)
            ) as gh,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaises(bump.RateLimited):
                bump.winget_rest(COMMITS)
            sent = gh.call_count
            with self.assertRaises(bump.RateLimited):
                bump.winget_rest(COMMITS.replace("1.8.2", "1.8.1"))
        self.assertEqual(gh.call_count, sent)

    def test_a_wait_past_the_run_budget_defers_without_sleeping_it(self) -> None:
        limited = (429, {"Retry-After": "3600"}, "{}")
        with (
            mock.patch.object(bump, "run_raw", side_effect=throttled(limited)) as gh,
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(bump.RateLimited),
        ):
            bump.winget_rest(COMMITS)
        self.assertEqual(gh.call_count, 1)
        self.assertNotIn(mock.call(3600.0), self.sleep.call_args_list)

    def test_reads_are_spaced_a_second_apart(self) -> None:
        with mock.patch.object(bump, "run_raw", side_effect=throttled((200, {}, "[]"))):
            bump.winget_rest(COMMITS)
            bump.winget_rest(COMMITS)
        self.assertGreater(self.sleep.call_args_list[-1].args[0], 0.9)

    def test_a_not_found_is_a_failure_not_a_rate_limit(self) -> None:
        missing: Response = (404, {}, '{"message":"Not Found"}')
        with (
            mock.patch.object(bump, "run_raw", side_effect=throttled(missing)),
            self.assertRaisesRegex(bump.BumpError, "HTTP 404"),
        ):
            bump.winget_rest(COMMITS)

    def test_a_manifest_429_past_curls_retries_defers_the_rest_of_the_run(self) -> None:
        def limited(url: str, dest: Path) -> Path:
            if url == bump.WINGET_INDEX:
                return winget_index_fetch(url, dest)
            raise bump.BumpError(
                "curl -fsSL --connect-timeout failed (22): curl: (22) The requested URL"
                " returned error: 429"
            )

        self.fetch.side_effect = limited
        with (
            mock.patch.object(bump, "run_raw") as gh,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaisesRegex(bump.RateLimited, "HTTP 429"):
                bump.winget_note(JQ, JQ_182)
            with self.assertRaises(bump.RateLimited):
                bump.winget_rest(COMMITS)
        gh.assert_not_called()

    def test_a_manifest_404_stays_a_failure(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "404"):
            bump.winget_manifest("jqlang.jq", "1.8.0")

    def test_gh_include_output_parses_to_status_headers_and_body(self) -> None:
        stdout = (
            "HTTP/2.0 404 Not Found\nContent-Type: application/json; charset=utf-8\n"
            "X-Ratelimit-Remaining: 4222\n\n"
            '{"message":"Not Found","status":"404"}'
        )
        proc = mock.Mock(returncode=1, stdout=stdout, stderr="gh: Not Found (HTTP 404)")
        with mock.patch.object(bump, "run_raw", return_value=proc):
            status, headers, body = bump.gh_response("repos/o/r/contents/x")
        self.assertEqual(status, 404)
        self.assertEqual(headers["x-ratelimit-remaining"], "4222")
        self.assertEqual(json.loads(body)["message"], "Not Found")


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class DeferredOutcomeTest(WingetCase):
    """A rate limit that outlasts the backoff defers the record; other errors still fail it."""

    def prepare(self, response: tuple[int, dict[str, str], str]) -> dict[str, Any]:
        tools = bump.expand_each({"w": {**EachTest.YAML, "where": {"updates": "lock"}}})
        jq = {"w/jqlang.jq": tools["w/jqlang.jq"]}
        with (
            tempfile.TemporaryDirectory() as out,
            mock.patch.object(bump, "run_raw", side_effect=throttled(response)),
            mock.patch.object(bump, "bot_prs", return_value=[]),
            contextlib.redirect_stderr(io.StringIO()),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            _, rows = bump.prepare_bump(
                "jq", list(jq), jq, POLICY, NOW, Path(out), True
            )
        return rows[0]

    def summary(self, row: dict[str, Any]) -> tuple[int, str]:
        err = io.StringIO()
        with tempfile.TemporaryDirectory() as out:
            Path(out, "results.json").write_text(
                json.dumps({"tools": [row], "bumps": []}), encoding="utf-8"
            )
            with (
                mock.patch.dict(
                    os.environ, {"GITHUB_STEP_SUMMARY": str(Path(out, "s.md"))}
                ),
                contextlib.redirect_stderr(err),
            ):
                code = bump.main(["summary", "--out", out])
        return code, err.getvalue()

    def test_a_rate_limited_record_is_deferred_and_still_fails_the_run(self) -> None:
        row = self.prepare(SECONDARY_LIMIT)
        self.assertEqual(row["outcome"], "deferred")
        self.assertIn("HTTP 429", row["detail"])
        code, err = self.summary(row)
        self.assertEqual(code, 1, "a throttled run must not pass quietly")
        self.assertIn(
            "::error::Version bump deferred by a GitHub rate limit for: w/jqlang.jq",
            err,
        )
        self.assertIn("HTTP 429", err)
        self.assertNotIn("Version bump failed for", err)

    def test_a_server_error_still_fails_the_record_and_the_summary(self) -> None:
        row = self.prepare((500, {}, '{"message":"Server Error"}'))
        self.assertEqual(row["outcome"], "failed")
        code, err = self.summary(row)
        self.assertEqual(code, 1)
        self.assertIn("::error::Version bump failed for: w/jqlang.jq", err)


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class EachTest(unittest.TestCase):
    """`each:` expands one policy entry into a tool per record of a YAML or JSON list."""

    YAML: ClassVar[dict[str, Any]] = {
        "file": str(WINGET / "records.yaml"),
        "each": ".packages.windows.winget",
        "key": "id",
        "version": "version",
        "source": {"type": "winget-pkgs"},
        "group": "winget-user",
    }
    JSON: ClassVar[dict[str, Any]] = {
        **YAML,
        "file": str(WINGET / "records.json"),
        "each": ".packages",
        "where": {"updates": "lock"},
        "group": "winget-machine",
    }

    def test_yaml_records_become_tools_named_entry_slash_id(self) -> None:
        entry = {**self.YAML, "where": {"updates": "lock"}}
        tools = bump.expand_each({"winget-user": entry, "other": {"file": "f"}})
        self.assertEqual(
            list(tools),
            [
                "winget-user/jqlang.jq",
                "winget-user/MikeFarah.yq",
                "winget-user/GitHub.cli",
                "winget-user/twpayne.chezmoi",
                "winget-user/sharkdp.hyperfine",
                "other",
            ],
        )
        gh = tools["winget-user/GitHub.cli"]
        self.assertEqual(gh["version"], ".packages.windows.winget[3].version")
        self.assertEqual(gh["source"], {"type": "winget-pkgs", "package": "GitHub.cli"})
        self.assertEqual(gh["group"], "winget-user")
        self.assertEqual(gh["class"], "third-party")
        self.assertNotIn("each", gh)
        self.assertEqual(bump.read_pin(gh["version"], Path(gh["file"])), "2.97.0")

    def test_where_keeps_only_records_matching_every_field(self) -> None:
        everything = bump.expand_each({"w": self.YAML})
        self.assertIn("w/Obsidian.Obsidian", everything)
        self.assertEqual(len(everything), 6)
        locked_everywhere = bump.expand_each(
            {"w": {**self.YAML, "where": {"updates": "lock", "hosts": "all"}}}
        )
        self.assertEqual(
            list(locked_everywhere),
            ["w/jqlang.jq", "w/MikeFarah.yq", "w/GitHub.cli", "w/twpayne.chezmoi"],
        )

    def test_json_records_expand_and_their_pin_rewrites_in_place(self) -> None:
        tools = bump.expand_each({"m": self.JSON})
        self.assertNotIn("m/Mozilla.Firefox", tools)
        zip7 = tools["m/7zip.7zip"]
        self.assertEqual(zip7["version"], ".packages[2].version")
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.json")
            shutil.copyfile(WINGET / "records.json", file)
            text = bump.read_exact(file)
            old = bump.read_pin(zip7["version"], file)
            line = bump.locate_line(text, zip7["version"], old, bump.yq_line(zip7["version"], file))
            bump.rewrite([{"file": str(file), "old": old, "new": "26.06", "line": line}])
            expected = json.loads(text)
            expected["packages"][2]["version"] = "26.06"
            self.assertEqual(json.loads(bump.read_exact(file)), expected)
            self.assertEqual(old, "26.04")

    def test_json_records_sharing_a_version_bump_only_the_named_one(self) -> None:
        before = (
            '{\n  "packages": [\n'
            '    {\n      "id": "A.One",\n      "version": "1.0.0"\n    },\n'
            '    {\n      "id": "B.Two",\n      "version": "1.0.0",\n      "hosts": ["h"]\n    },\n'
            '    {"id": "C.Three", "version": "1.0.0", "commands": ["c"]}\n'
            "  ]\n}\n"
        )
        after = before.replace(
            '"B.Two",\n      "version": "1.0.0"', '"B.Two",\n      "version": "1.1.0"'
        )
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.json")
            file.write_text(before, encoding="utf-8")
            entry = {**self.JSON, "file": str(file), "where": {}}
            entry["source"] = {"type": "github-release"}
            tool = bump.expand_each({"m": entry})["m/B.Two"]
            rel = bump.Release("1.1.0", "v1.1.0", NOW)
            edits, _ = bump.planned_edits(tool, rel, Path(tmp), POLICY)
            bump.rewrite(edits)
            self.assertEqual(file.read_bytes(), after.encode())

    def test_a_json_pin_outside_each_is_still_edited_by_line(self) -> None:
        before = '{\n  "inputs": {\n    "a-b": {\n      "default": "1.0.0"\n    }\n  }\n}\n'
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "action.json")
            file.write_text(before, encoding="utf-8")
            tool = {
                "file": str(file),
                "version": '.inputs["a-b"].default',
                "source": {"type": "github-release"},
            }
            rel = bump.Release("1.1.0", "v1.1.0", NOW)
            edits, _ = bump.planned_edits(tool, rel, Path(tmp), POLICY)
            self.assertEqual(edits[0]["line"], 4)
            bump.rewrite(edits)
            self.assertEqual(file.read_text(encoding="utf-8"), before.replace("1.0.0", "1.1.0"))

    def test_an_unquoted_float_like_yaml_version_fails_the_policy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.yaml")
            file.write_text("l:\n  - {id: 7zip.7zip, version: 26.04}\n", encoding="utf-8")
            with self.assertRaisesRegex(SystemExit, r"7zip\.7zip.*26\.04.*quote"):
                bump.expand_each({"w": {**self.YAML, "file": str(file), "each": ".l"}})

    def test_a_duplicate_id_fails_the_policy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "dup.yaml")
            file.write_text(
                "l:\n  - {id: a.b, version: 1.0.0}\n  - {id: a.b, version: 2.0.0}\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(SystemExit, "a.b"):
                bump.expand_each({"w": {**self.YAML, "file": str(file), "each": ".l"}})


class ChangedManifestTest(unittest.TestCase):
    """A bump whose installer manifest changed leaves its group and waits for review."""

    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)

    def prepare(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        names = ["w/jqlang.jq", "w/MikeFarah.yq"]
        tools = {n: {"class": "third-party", "file": "f"} for n in names}

        def resolve(row: dict[str, Any], *_: Any) -> list[dict[str, Any]]:
            row["current"], row["target"] = "1.8.1", "1.8.2"
            if row["tool"] == "w/jqlang.jq":
                row["manifestChanges"] = MANIFEST_CHANGES
            return [{"path": row["tool"], "old": "1.8.1", "new": "1.8.2"}]

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(bump, "resolve_tool", side_effect=resolve),
            mock.patch.object(bump, "bot_prs", return_value=[]),
        ):
            return bump.prepare_bump("w", names, tools, {"tools": tools}, NOW, Path(tmp), True)

    def test_a_changed_manifest_patch_gets_its_own_bump(self) -> None:
        bumps, rows = self.prepare()
        by_name = {b["name"]: b for b in bumps}
        self.assertEqual(by_name["w/jqlang.jq"]["branch"], "version-bump/w--jqlang.jq")
        self.assertEqual(by_name["w/jqlang.jq"]["split"], "changed-manifest")
        self.assertEqual(
            {r["tool"]: r["bump"] for r in rows},
            {"w/jqlang.jq": "w/jqlang.jq", "w/MikeFarah.yq": "w"},
        )

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_a_split_record_and_its_group_can_both_be_branches(self) -> None:
        bumps, _ = self.prepare()
        branches = sorted(b["branch"] for b in bumps)
        self.assertEqual(branches, ["version-bump/w", "version-bump/w--jqlang.jq"])
        group, split = branches
        self.assertFalse(split.startswith(group + "/") or group.startswith(split + "/"))
        with tempfile.TemporaryDirectory() as tmp:
            git = ["git", "-C", tmp]
            ident = ["-c", "user.name=t", "-c", "user.email=t@t"]
            bump.run([*git, "init", "-q"])
            bump.run([*git, *ident, "commit", "-q", "--allow-empty", "-m", "c"])
            head = bump.run([*git, "rev-parse", "HEAD"]).strip()
            for branch in branches:
                bump.run([*git, "check-ref-format", "--branch", branch])
                bump.run([*git, "update-ref", f"refs/heads/{branch}", head])
            listed = bump.run(
                [*git, "for-each-ref", "--format=%(refname:short)", "refs/heads/version-bump"]
            )
            self.assertEqual(sorted(listed.split()), branches)

    def test_two_units_on_one_branch_fail_the_policy_load(self) -> None:
        clash = {
            "cooldownDays": POLICY["cooldownDays"],
            "tools": {"w/jqlang.jq": {"file": "f"}, "w--jqlang.jq": {"file": "f"}},
        }
        with (
            mock.patch.object(bump, "yq_json", return_value=clash),
            self.assertRaisesRegex(
                SystemExit, r"w--jqlang\.jq.*w/jqlang\.jq.*version-bump/w--jqlang\.jq"
            ),
        ):
            bump.load_policy(Path("policy.yaml"))
        grouped = {
            "cooldownDays": POLICY["cooldownDays"],
            "tools": {"g": {"file": "f", "group": "g"}, "a": {"file": "f", "group": "g"}},
        }
        with mock.patch.object(bump, "yq_json", return_value=grouped):
            self.assertEqual(set(bump.load_policy(Path("policy.yaml"))["tools"]), {"g", "a"})

    def test_branch_names_keep_plain_names_and_make_record_names_ref_safe(self) -> None:
        cases = {
            "winget-user": "version-bump/winget-user",
            "Microsoft.WinGet.Client": "version-bump/Microsoft.WinGet.Client",
            "w/Odd..Id~x": "version-bump/w--Odd.Id-x",
        }
        for name, branch in cases.items():
            self.assertEqual(bump.new_bump(name, ["x"])["branch"], branch)

    def test_a_changed_manifest_is_never_armed_and_an_unchanged_one_is(self) -> None:
        _, rows = self.prepare()
        now = dt.datetime.now(dt.UTC).isoformat()
        for row, armed in ((rows[0], False), (rows[1], True)):
            pin: dict[str, Any] = {"pr": 9, "tagCooldown": 0}
            with (
                self.subTest(row["tool"]),
                mock.patch.object(bump, "run") as run,
                mock.patch.object(bump, "run_raw", return_value=DISARMED) as run_raw,
            ):
                bump.arm_auto_merge(pin, [row], "o/r", {"sha": "a" * 40, "date": now})
            self.assertEqual(pin["autoMerge"], armed)
            if not armed:
                run.assert_not_called()
                self.assertIn("--disable-auto", run_raw.call_args.args[0])
                self.assertIn("installer manifest changed", pin["detail"])

    def test_the_pr_body_tables_old_and_new_values(self) -> None:
        _, rows = self.prepare()
        row = {
            **rows[0],
            "class": "third-party",
            "releaseUrl": "u",
            "targetCooldown": 3,
            "verification": "v",
            "edits": [],
        }
        body = bump.pr_body({"paths": ["f"], "targets": "t"}, [row], "url", "p", [])
        self.assertIn("| Tool | Field | Old | New |", body)
        self.assertIn("| w/jqlang.jq | Installer count | 2 | 3 |", body)
        unchanged = [{**row, "manifestChanges": []}]
        plain = bump.pr_body({"paths": ["f"], "targets": "t"}, unchanged, "url", "p", [])
        self.assertNotIn("| Tool | Field | Old | New |", plain)


REPO = SCRIPT.parents[3]
OWN_POLICY = REPO / ".github" / "version-bump" / "policy.yaml"


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class OwnPolicyPinsTest(unittest.TestCase):
    """This repository's own policy: every pin it names is one line a bump can rewrite."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = bump.yq_json(".", OWN_POLICY)

    def assert_one_line(self, path: Any, file: Path) -> str:
        text = bump.read_exact(file)
        if isinstance(path, dict):
            return bump.regex_pin(text, path["regex"])[0]
        old = bump.yq_json(path, file)
        self.assertIsInstance(old, str, f"{path} in {file} is not a string scalar")
        bump.locate_line(text, path, old, bump.yq_line(path, file))
        return old

    def test_cooldowns_come_from_the_standards_org_policy(self) -> None:
        self.assertNotIn("cooldownDays", self.policy)

    def test_every_tool_sets_a_line(self) -> None:
        for name, tool in self.policy["tools"].items():
            with self.subTest(tool=name):
                self.assertIn(tool.get("line"), {"major", "minor"})

    def test_every_version_and_field_pin_is_on_one_line(self) -> None:
        for name, tool in self.policy["tools"].items():
            with self.subTest(tool=name):
                file = REPO / tool["file"]
                scalar = self.assert_one_line(tool["version"], file)
                self.assertIsNotNone(
                    bump.parse_version(bump.pinned_version(tool, scalar))
                )
                for item in tool.get("fields", []):
                    self.assert_one_line(
                        item["path"], REPO / item.get("file", tool["file"])
                    )

    def test_tools_in_one_group_pin_the_same_release(self) -> None:
        tools = self.policy["tools"]
        for group, names in bump.group_units(tools).items():
            with self.subTest(group=group):
                versions = {
                    bump.pinned_version(
                        tools[n],
                        self.assert_one_line(
                            tools[n]["version"], REPO / tools[n]["file"]
                        ),
                    )
                    for n in names
                }
                self.assertEqual(len(versions), 1, f"{group} pins {sorted(versions)}")


class LaneGateTest(unittest.TestCase):
    """A bump arms only once both AI review lanes posted a clean verdict on its tip."""

    def test_publish_arms_a_bump_only_once_both_lanes_reviewed_the_tip(self) -> None:
        def verdict(lane: str, sha: str, findings: int = 0) -> str:
            body = (
                f"<!-- claude-lane-reviewed-head lane={lane} sha={sha} -->\n"
                "<!-- claude-lane-reviewed-base ref=main merge-base=none caller=x -->\n"
                f"**{lane}** reviewed `{sha}`: read 2 of 2 changed file(s); "
                f"{findings} finding(s), 0 as inline comments."
            )
            return json.dumps(body) + "\n"

        sha, old_sha = "a" * 40, "b" * 40
        both = verdict("claude-review", sha) + verdict("claude-security-review", sha)
        partial = json.dumps(
            f"<!-- claude-lane-reviewed-head lane=claude-security-review sha={sha} -->\n"
            f"**claude-security-review** partial review of `{sha}`: read 1 of 2 changed "
            "file(s). 0 finding(s) in what was read, 0 as inline comments. "
            "This head is not reviewed."
        )
        quoted = json.dumps(
            f"see <!-- claude-lane-reviewed-head lane=claude-security-review sha={sha} -->\n"
            f"**claude-security-review** reviewed `{sha}`: read 2 of 2 changed file(s); "
            "0 finding(s), 0 as inline comments."
        )
        cases = {
            "no verdict": ("", "claude-review and claude-security-review"),
            "one lane": (verdict("claude-review", sha), "claude-security-review"),
            "older head": (
                verdict("claude-review", old_sha) + verdict("claude-security-review", old_sha),
                "claude-review and claude-security-review",
            ),
            "summary-only finding": (
                verdict("claude-review", sha)
                + verdict("claude-security-review", sha, findings=1),
                "claude-security-review",
            ),
            "partial review": (
                verdict("claude-review", sha) + partial + "\n",
                "claude-security-review",
            ),
            "marker not opening the comment": (
                verdict("claude-review", sha) + quoted + "\n",
                "claude-security-review",
            ),
            "both lanes": (both, None),
        }
        rowsets = {
            "patch": [{"tool": "x", "current": "2.9.0", "target": "2.9.1"}],
            "major": [{"tool": "x", "current": "2.9.0", "target": "3.0.0"}],
            "0.x to 1.0": [
                {"current": "1.4.0", "target": "1.5.0"},
                {"current": "0.24.2", "target": "1.0.0"},
            ],
        }
        marker = "<!-- version-bump-targets: t -->"
        open_pr = {"number": 9, "body": marker, "mergeable": "MERGEABLE"}
        tip = {"sha": sha, "date": (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()}
        for (name, (comments, waiting)), (kind, rows) in (
            (c, r) for c in cases.items() for r in rowsets.items()
        ):

            def fake_run(args: list[str], **_: Any) -> str:
                if "--paginate" not in args:
                    return ""
                self.assertIn('select(.user.login == "github-actions[bot]")', args[-1])
                return comments

            with (
                self.subTest(name, rows=kind),
                mock.patch.object(bump, "own_prs", return_value=[open_pr]),
                mock.patch.object(bump, "branch_tip", return_value=tip),
                mock.patch.object(bump, "run", side_effect=fake_run) as run,
                mock.patch.object(bump, "run_raw", return_value=DISARMED),
            ):
                pin = {"branch": "b", "name": "n", "targets": "t"}
                bump.publish_bump(
                    pin, rows, Path(), "o/r", "base", "app", "u", {}, "main"
                )
                armed = [c.args[0] for c in run.call_args_list if "--auto" in c.args[0]]
                if waiting is None:
                    self.assertEqual(
                        armed, [["gh", "pr", "merge", "9", "-R", "o/r", "--auto", "--squash"]]
                    )
                    self.assertTrue(pin["autoMerge"])
                else:
                    self.assertEqual(armed, [], "an unreviewed bump must not be armed")
                    self.assertFalse(pin["autoMerge"])
                    self.assertEqual(
                        pin["detail"],
                        f"waits for {waiting} on {sha[:12]}",
                    )

    def test_a_bump_unreviewed_past_the_stall_limit_fails(self) -> None:
        stale = (dt.datetime.now(dt.UTC) - dt.timedelta(days=4)).isoformat()
        fresh = (dt.datetime.now(dt.UTC) - dt.timedelta(days=1)).isoformat()
        pin = {"pr": 9}
        with (
            mock.patch.object(bump, "unreviewed_lanes", return_value=["claude-review"]),
            mock.patch.object(bump, "run_raw", return_value=DISARMED),
            mock.patch.object(bump, "run") as run,
        ):
            bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": fresh})
            self.assertFalse(pin["autoMerge"])
            with self.assertRaisesRegex(bump.BumpError, r"waits for claude-review .* for 4 days"):
                bump.arm_auto_merge(pin, [], "o/r", {"sha": "a" * 40, "date": stale})
            self.assertNotIn("--auto", [a for c in run.call_args_list for a in c.args[0]])

    def test_an_already_open_bump_still_unknown_says_so(self) -> None:
        open_pr = {"number": 9, "body": "<!-- version-bump-targets: t -->", "mergeable": "UNKNOWN"}
        pin = {"branch": "b", "name": "n", "targets": "t"}
        with (
            mock.patch.object(bump, "own_prs", return_value=[open_pr]),
            mock.patch.object(bump, "branch_tip", return_value={"sha": "a" * 40, "date": "x"}),
            mock.patch.object(bump, "arm_auto_merge"),
        ):
            bump.publish_bump(pin, [], Path(), "o/r", "base", "app", "u", {}, "main")
        self.assertEqual(pin["outcome"], "already-open")
        self.assertEqual(
            pin["detail"], f"mergeable still UNKNOWN after {bump.MERGEABLE_TRIES} reads"
        )


if __name__ == "__main__":
    unittest.main()
