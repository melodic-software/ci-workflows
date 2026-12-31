from __future__ import annotations

import datetime as dt
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

import pins
import prepare
import runtime
import sources
from test_helpers import needs_yq
from test_helpers import require_non_none as _require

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


def release(version: str, days_old: float) -> sources.Release:
    return sources.Release(version, f"v{version}", NOW - dt.timedelta(days=days_old))


def init_temp_git_repo(root: Path, files: dict[str, bytes] | None = None) -> str:
    git = ["git", "-C", str(root)]
    ident = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]
    runtime.run([*git, "init", "-q"])
    if files:
        for rel, content in files.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        runtime.run([*git, "add", "--", *files])
        runtime.run([*git, *ident, "commit", "-q", "-m", "initial"])
    else:
        runtime.run([*git, *ident, "commit", "-q", "--allow-empty", "-m", "initial"])
    return runtime.run([*git, "rev-parse", "HEAD"]).strip()


def dry_run_prepare(
    unit: str,
    tools: dict[str, dict[str, Any]],
    resolve: Any,
    prs: Any = lambda _: [],
    taken: tuple[str, ...] = (),
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    with tempfile.TemporaryDirectory() as tmp:
        run = prepare.PrepareContext(
            policy={"tools": tools},
            now=NOW,
            out=Path(tmp),
            dry_run=True,
            taken=taken,
            hooks=prepare.PrepareHooks(resolve_tool=resolve, bot_prs=prs),
        )
        bumps, rows = bump.prepare_bump(unit, list(tools), tools, run)
    return bumps, rows


def arm_now(
    pin: dict[str, Any], rows: list[dict[str, Any]]
) -> tuple[mock.Mock, mock.Mock]:
    tip = {"sha": "a" * 40, "date": dt.datetime.now(dt.UTC).isoformat()}
    with (
        mock.patch.object(runtime, "run") as run,
        mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
    ):
        bump.arm_auto_merge(pin, rows, "o/r", tip)
    return run, run_raw


class ReviewedLanesCase(unittest.TestCase):
    def setUp(self) -> None:
        self.enterContext(mock.patch.object(bump, "unreviewed_lanes", return_value=[]))

    def assert_armed(self, pin: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        run, run_raw = arm_now(pin, rows)
        run.assert_not_called()
        run_raw.assert_called_once()
        self.assertIn("--auto", run_raw.call_args.args[0])
        self.assertTrue(pin["autoMerge"])

    def assert_disarmed(self, pin: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        run, run_raw = arm_now(pin, rows)
        run.assert_not_called()
        run_raw.assert_called_once()
        self.assertIn("--disable-auto", run_raw.call_args.args[0])
        self.assertFalse(pin["autoMerge"])


class VersionClassTest(unittest.TestCase):
    def test_parse_rejects_prereleases(self) -> None:
        self.assertEqual(bump.parse_version("2.15.1"), (2, 15, 1))
        self.assertIsNone(bump.parse_version("2.16.0-rc.1"))
        self.assertIsNone(bump.parse_version("v2.16.0"))

    def test_parse_ignores_a_numeric_build_suffix(self) -> None:
        self.assertEqual(bump.parse_version("25.0.5.1+2"), (25, 0, 5, 1))
        self.assertIsNone(bump.parse_version("2.0.0+incompatible"))
        self.assertIsNone(bump.parse_version("25.0.5+8.0.LTS"))

    def test_parse_rejects_text_after_a_version(self) -> None:
        for text in (
            "1.23.0; rm -rf x",
            "1.23.0 extra",
            "1.23.0\n",
            "25.0.5+8\n",
            "\uff11.23.0",
            "1.\u0662\u0663.0",
        ):
            with self.subTest(text=text):
                self.assertIsNone(bump.parse_version(text))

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


class SelectTest(unittest.TestCase):
    def test_latest_past_cooldown_is_taken(self) -> None:
        sel = bump.select(
            [release("1.2.0", 5), release("1.1.0", 20)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(_require(sel.chosen).version, "1.2.0")
        self.assertEqual(_require(sel.latest).version, "1.2.0")
        self.assertEqual(bump.days_between(_require(sel.oldest_newer).date, NOW), 20)

    def test_young_latest_falls_back_to_older_release(self) -> None:
        sel = bump.select(
            [release("1.2.0", 1), release("1.1.0", 4)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(_require(sel.latest).version, "1.2.0")
        self.assertEqual(_require(sel.chosen).version, "1.1.0")

    def test_major_waits_seven_days_while_minor_waits_three(self) -> None:
        sel = bump.select(
            [release("2.0.0", 5), release("1.3.0", 5)], "1.0.0", POLICY, THIRD, NOW
        )
        self.assertEqual(_require(sel.chosen).version, "1.3.0")
        self.assertEqual(sel.cooldown, 7)

    def test_nothing_past_cooldown(self) -> None:
        sel = bump.select([release("1.0.1", 2)], "1.0.0", POLICY, THIRD, NOW)
        self.assertIsNone(sel.chosen)
        self.assertEqual(_require(sel.latest).version, "1.0.1")

    def test_own_release_has_no_cooldown(self) -> None:
        sel = bump.select(
            [release("2.16.0", 0)], "2.15.1", POLICY, {"class": "own"}, NOW
        )
        self.assertEqual(_require(sel.chosen).version, "2.16.0")

    def test_never_downgrades_and_ignores_prereleases(self) -> None:
        rels = [release("0.9.0", 30), release("1.0.0", 30), release("1.1.0-rc1", 30)]
        sel = bump.select(rels, "1.0.0", POLICY, THIRD, NOW)
        self.assertIsNone(sel.latest)
        self.assertIsNone(sel.chosen)

    def test_a_release_with_text_after_its_version_is_never_chosen(self) -> None:
        rels = [release("1.26.0\n", 30), release("1.25.1", 30)]
        sel = bump.select(rels, "1.25.0", POLICY, THIRD, NOW)
        self.assertEqual(_require(sel.latest).version, "1.25.1")
        self.assertEqual(_require(sel.chosen).version, "1.25.1")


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

    def test_digest_case(self) -> None:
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
            pins.replace_on_line(text, 2, "1.0.0", "1.1.0"),
            'a:\n  version: "1.1.0"\n  other: "1.0.0"\n',
        )

    def test_locate_line_ignores_yq_offset_after_header_comments(self) -> None:
        text = '# header\n# more\ncalibre:\n  version: "9.16.0"\n  other: "9.16.0"\n'
        self.assertEqual(pins.locate_line(text, ".calibre.version", "9.16.0", 2), 4)

    def test_locate_line_list_entries_and_ambiguity(self) -> None:
        text = "files:\n  - path: a\n    url: u/a\n  - path: b\n    url: u/b\n"
        self.assertEqual(pins.locate_line(text, ".files[1].url", "u/b", 1), 5)
        dup = "a:\n  v: 1.0\nb:\n  v: 1.0\n"
        self.assertEqual(pins.locate_line(dup, ".b.v", "1.0", 4), 4)
        with self.assertRaises(bump.BumpError):
            pins.locate_line(dup, ".b.v", "1.0", 3)

    def test_locate_line_quoted_key(self) -> None:
        text = 'tools:\n  "go:x.org/a/cmd/b": "0.52.0"\n  "go:x.org/a/c": "0.52.0"\n'
        path = '.tools."go:x.org/a/cmd/b"'
        self.assertEqual(pins.locate_line(text, path, "0.52.0", 0), 2)

    def test_locate_line_flow_map_entries(self) -> None:
        text = (
            "winget:\n"
            '  - {id: A.B, version: "33.0.1", updates: lock}\n'
            '  - {id: C.D, version: "33.0.10"}\n'
            "bun:\n"
            '  - {package: "@biomejs/biome", version: "2.6.8"}\n'
            "  - {version: 6.48.0, package: knip}\n"
        )
        self.assertEqual(pins.locate_line(text, ".winget[0].version", "33.0.1", 0), 2)
        path = '.bun[] | select(.package == "@biomejs/biome") | .version'
        self.assertEqual(pins.locate_line(text, path, "2.6.8", 0), 5)
        path = '.bun[] | select(.package == "knip") | .version'
        self.assertEqual(pins.locate_line(text, path, "6.48.0", 0), 6)
        with self.assertRaises(bump.BumpError):
            pins.locate_line(text, ".winget[0].id", "33.0.1", 0)
        nested = 'tools:\n  biome: {version: 2.6.8}\n  "npm:knip": {pin: x, version: "6.48.0"}\n'
        self.assertEqual(
            pins.locate_line(nested, ".tools.biome.version", "2.6.8", 0), 2
        )
        path = '.tools."npm:knip".version'
        self.assertEqual(pins.locate_line(nested, path, "6.48.0", 0), 3)

    def test_replace_on_line_refuses_ambiguity(self) -> None:
        with self.assertRaises(bump.BumpError):
            pins.replace_on_line("x: 1.0 1.0\n", 1, "1.0", "2.0")


class PinShapesTest(unittest.TestCase):
    def test_regex_pin_read_plan_label_and_splice_keeps_crlf(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "lock.psd1")
            before = b"# keep comment\r\nVersion = '1.2.3'\r\nOther = '1.2.3'\r\n"
            file.write_bytes(before)
            spec = {"regex": r"^Version\s*=\s*'([^']+)'"}
            pin = pins.pin_for(spec, file)
            self.assertIsInstance(pin, pins.RegexPin)
            self.assertEqual(pin.label, spec["regex"])
            self.assertEqual(pin.read(), "1.2.3")
            edit = pin.plan("1.3.0")
            self.assertEqual(edit.line, 2)
            self.assertEqual(
                edit.to_result(),
                {"path": spec["regex"], "old": "1.2.3", "new": "1.3.0"},
            )
            pins.rewrite([edit])
            self.assertEqual(
                file.read_bytes(),
                before.replace(b"Version = '1.2.3'", b"Version = '1.3.0'"),
            )

    @needs_yq
    def test_yq_flow_map_and_json_path_pins_preserve_every_other_byte(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            yml = Path(tmp, "pins.yaml")
            yml_before = (
                "# top comment\r\n"
                "items:\r\n"
                '  - {id: A.B, version: "1.0.0"}  # inline\r\n'
                '  - {id: C.D, version: "1.0.0"}\r\n'
            )
            yml.write_bytes(yml_before.encode("utf-8"))
            y_pin = pins.pin_for('.items[] | select(.id == "C.D") | .version', yml)
            self.assertIsInstance(y_pin, pins.YqLinePin)
            y_edit = y_pin.plan("2.0.0")
            self.assertEqual(y_edit.line, 4)
            pins.rewrite([y_edit])
            self.assertEqual(
                yml.read_bytes(),
                yml_before.replace(
                    'C.D, version: "1.0.0"', 'C.D, version: "2.0.0"'
                ).encode("utf-8"),
            )

            js = Path(tmp, "records.json")
            js_before = (
                '{\r\n  "packages": [\r\n'
                '    {"id": "A", "version": "1.0.0"},\r\n'
                '    {"id": "B", "version": "1.0.0"}\r\n'
                "  ]\r\n}\r\n"
            )
            js.write_bytes(js_before.encode("utf-8"))
            j_pin = pins.pin_for(".packages[1].version", js, by_path=True)
            self.assertIsInstance(j_pin, pins.JsonPathPin)
            j_edit = j_pin.plan("2.0.0")
            self.assertIsNone(j_edit.line)
            pins.rewrite([j_edit])
            self.assertEqual(
                js.read_bytes(),
                js_before.replace(
                    '"B", "version": "1.0.0"', '"B", "version": "2.0.0"'
                ).encode("utf-8"),
            )

    def test_a_json_path_that_leads_to_no_string_is_refused(self) -> None:
        text = '{"a": [{"b": "1"}, "2"], "c": 3}'
        self.assertEqual(pins.json_value_span(text, ".a[0].b"), (13, 16))
        self.assertEqual(pins.json_value_span(text, ".a[1]"), (19, 22))
        refusals = {
            ".a[2]": "is not in the file",
            ".a.b": "expected {",
            ".c[0]": r"expected \[",
            ".c": "is not a string scalar",
            ".a[*]": "is not a plain key and index path",
        }
        for path, reason in refusals.items():
            with (
                self.subTest(path=path),
                self.assertRaisesRegex(bump.BumpError, reason),
            ):
                pins.json_value_span(text, path)


class LineAndFormatTest(unittest.TestCase):
    def test_line_keeps_releases_inside_the_pin_line(self) -> None:
        rels = [release("7.0.0", 30), release("6.1.0", 30), release("6.0.9", 30)]
        major = bump.select(rels, "6.0.3", POLICY, {**THIRD, "line": "major"}, NOW)
        self.assertEqual(_require(major.chosen).version, "6.1.0")
        minor = bump.select(rels, "6.0.3", POLICY, {**THIRD, "line": "minor"}, NOW)
        self.assertEqual(_require(minor.chosen).version, "6.0.9")
        free = bump.select(rels, "6.0.3", POLICY, THIRD, NOW)
        self.assertEqual(_require(free.chosen).version, "7.0.0")

    def test_pinned_version_reads_the_format(self) -> None:
        tool = {"format": "pyright[nodejs]=={version}"}
        self.assertEqual(
            bump.pinned_version(tool, "pyright[nodejs]==1.1.411"), "1.1.411"
        )
        npm_tool = {"format": "@upstash/context7-mcp@{version}"}
        self.assertEqual(
            bump.pinned_version(npm_tool, "@upstash/context7-mcp@4.1.1"), "4.1.1"
        )
        self.assertEqual(bump.pinned_version({}, "3.14.8"), "3.14.8")
        with self.assertRaises(bump.BumpError):
            bump.pinned_version(tool, "ruff==0.17.0")

    def test_locate_line_sequence_item_and_whole_value(self) -> None:
        text = "uv:\n  dev:\n    - ruff==0.17.0\n    - mypy==2.3.1\n"
        path = '.uv.dev[] | select(test("^ruff=="))'
        self.assertEqual(pins.locate_line(text, path, "ruff==0.17.0", 1), 3)
        mods = 'm:\n  - name: a\n    version: "0.11.0"\n  - name: b\n    version: "1.1.0"\n'
        path = '.m[] | select(.name == "b") | .version'
        self.assertEqual(pins.locate_line(mods, path, "1.1.0", 1), 5)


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
        match = bump.TARGETS_MARKER.search(body)
        self.assertEqual(_require(match).group(1), "a=1.1,c=2.0")


class LineCapTest(unittest.TestCase):
    def test_reports_the_newest_release_outside_the_line(self) -> None:
        rels = [release("7.7.0", 30), release("7.6.7", 30)]
        tool = {**THIRD, "line": "minor"}
        sel = bump.select(rels, "7.6.6", POLICY, tool, NOW)
        self.assertEqual(_require(sel.chosen).version, "7.6.7")
        self.assertEqual(_require(sel.beyond_line).version, "7.7.0")
        only = bump.select([release("7.7.0", 30)], "7.6.6", POLICY, tool, NOW)
        self.assertIsNone(only.chosen)
        self.assertEqual(_require(only.beyond_line).version, "7.7.0")
        self.assertIsNone(bump.select(rels, "7.6.6", POLICY, THIRD, NOW).beyond_line)


class RegexPinTest(unittest.TestCase):
    PSD1 = "@{\n    Version = '0.1.36'\n    Msi = @{ Sha256 = 'abc' }\n}\n"

    def test_requires_one_group_and_one_line(self) -> None:
        with self.assertRaises(bump.BumpError):
            pins.regex_pin(self.PSD1, r"=\s*'([^']+)'")
        with self.assertRaises(bump.BumpError):
            pins.regex_pin(self.PSD1, r"Version")

    def test_two_edits_on_one_line_and_a_second_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            a, b = Path(tmp, "a.psd1"), Path(tmp, "b.yaml")
            a.write_text("Version = '1.0.0'\n", encoding="utf-8")
            b.write_text("image: x:1.0.0@sha256:aaa\n", encoding="utf-8")
            pins.rewrite(
                [
                    pins.pin_for({"regex": r"Version = '([^']+)'"}, a).plan("2.0.0"),
                    pins.pin_for({"regex": r"x:([^@]+)@"}, b).plan("2.0.0"),
                    pins.pin_for({"regex": r"@sha256:([a-z]+)"}, b).plan("bbb"),
                ]
            )
            self.assertEqual(a.read_text(encoding="utf-8"), "Version = '2.0.0'\n")
            self.assertEqual(
                b.read_text(encoding="utf-8"), "image: x:2.0.0@sha256:bbb\n"
            )


class InstallCommandPinTest(unittest.TestCase):
    COMMAND = "Install-PSResource PSScriptAnalyzer -Version {} -TrustRepository\n"

    def bump_to(self, version: str, text: str) -> str:
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "install.ps1")
            file.write_text(text, encoding="utf-8")
            tool = {
                **THIRD,
                "source": {"type": "psgallery", "package": "PSScriptAnalyzer"},
                "file": str(file),
                "version": {
                    "regex": "Install-PSResource PSScriptAnalyzer"
                    " -Version ([0-9.]+) -TrustRepository$"
                },
            }
            try:
                with mock.patch.object(bump.Verifier, "registry"):
                    edits, _ = bump.planned_edits(
                        tool, bump.Release(version, version, NOW), Path(tmp), POLICY
                    )
                pins.rewrite(edits)
            except bump.BumpError:
                self.assertEqual(file.read_text(encoding="utf-8"), text)
                raise
            return file.read_text(encoding="utf-8")

    def test_a_release_moves_the_version_in_the_command(self) -> None:
        self.assertEqual(
            self.bump_to("1.26.0", self.COMMAND.format("1.0.0")),
            self.COMMAND.format("1.26.0"),
        )

    def test_a_version_with_text_after_it_is_never_written(self) -> None:
        for version in (
            "1.26.0; rm -rf x",
            "1.26.0 extra",
            "1.26.0\n",
            '1.26.0" -Fix "',
            "\uff11.26.0",
        ):
            with (
                self.subTest(version=version),
                self.assertRaisesRegex(bump.BumpError, "not a plain version"),
            ):
                self.bump_to(version, self.COMMAND.format("1.0.0"))

    def test_a_build_suffix_the_pattern_cannot_hold_is_not_written(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "would not read back"):
            self.bump_to("1.26.0+8", self.COMMAND.format("1.0.0"))

    def test_a_command_changed_elsewhere_is_not_bumped(self) -> None:
        for text in (
            self.COMMAND.format("1.0.0 -Reinstall"),
            self.COMMAND.format("1.0.0; rm -rf x"),
            self.COMMAND.format("1.0.0").replace("PSScriptAnalyzer", "Other"),
        ):
            with (
                self.subTest(text=text),
                self.assertRaisesRegex(
                    bump.BumpError, r"PSScriptAnalyzer.*\(0 found\)"
                ),
            ):
                self.bump_to("1.26.0", text)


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
            mock.patch.object(runtime, "run", side_effect=["trunk\n", "2\n"]),
            self.assertRaises(SystemExit),
        ):
            bump.checked_out_default_branch("o/r", "abc")

    def test_behind_or_equal_returns_the_default_branch(self) -> None:
        with mock.patch.object(runtime, "run", side_effect=["trunk\n", "0\n"]) as run:
            self.assertEqual(bump.checked_out_default_branch("o/r", "abc"), "trunk")
        self.assertIn("repos/o/r/compare/trunk...abc", run.call_args.args[0])


class ToolIsolationTest(unittest.TestCase):
    def test_an_unexpected_exception_fails_only_that_tool(self) -> None:
        tools = {"a": {"class": "own", "file": "f"}, "b": {"class": "own", "file": "f"}}
        policy = {"tools": tools}

        def resolve(row: dict[str, Any], *_: Any, **__: Any) -> None:
            if row["tool"] == "a":
                raise KeyError("realm")
            row["outcome"] = "current"

        with tempfile.TemporaryDirectory() as tmp:
            hooks = prepare.PrepareHooks(resolve_tool=resolve, bot_prs=lambda _: [])
            run = prepare.PrepareContext(
                policy, NOW, Path(tmp), dry_run=True, hooks=hooks
            )
            _, rows = bump.prepare_bump("a", ["a"], tools, run)
            self.assertEqual(rows[0]["outcome"], "failed")
            self.assertEqual(rows[0]["detail"], "KeyError: 'realm'")
            _, rows = bump.prepare_bump("b", ["b"], tools, run)
            self.assertEqual(rows[0]["outcome"], "current")


class MajorSplitTest(unittest.TestCase):
    MOVES: ClassVar[dict[str, tuple[str, str]]] = {
        "a": ("1.2.0", "2.0.0"),
        "b": ("1.2.0", "1.3.0"),
        "z": ("0.4.0", "0.5.0"),
    }

    def setUp(self) -> None:
        self.flags: dict[str, dict[str, Any]] = {}

    def run_group(
        self,
        names: list[str],
        moves: dict[str, tuple[str, str] | None],
        taken: tuple[str, ...] = (),
        stale: dict[str, list[dict[str, Any]]] | None = None,
        sources: dict[str, Any] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        tools = {
            n: {"class": "third-party", "file": "f", "source": (sources or {}).get(n)}
            for n in names
        }

        def resolve(
            row: dict[str, Any], *_: Any, **__: Any
        ) -> list[pins.PinEdit] | None:
            move = moves[row["tool"]]
            if move is None:
                row["current"], row["outcome"] = "1.0.0", "current"
                return None
            row["current"], row["target"] = move
            row.update(self.flags.get(row["tool"], {}))
            return [
                pins.PinEdit(
                    pins.YqLinePin(Path("f"), row["tool"]), move[0], move[1], 1
                )
            ]

        def prs(branch: str) -> list[dict[str, Any]]:
            return (stale or {}).get(branch, [])

        return dry_run_prepare("g", tools, resolve, prs, taken)

    def test_major_and_minor_become_two_bumps(self) -> None:
        bumps, rows = self.run_group(
            ["a", "b"], {"a": self.MOVES["a"], "b": self.MOVES["b"]}
        )
        by_name = {b["name"]: b for b in bumps}
        self.assertEqual(by_name["a"]["branch"], "version-bump/a")
        self.assertEqual(by_name["g"]["branch"], "version-bump/g")
        self.assertEqual({r["tool"]: r["bump"] for r in rows}, {"a": "a", "b": "g"})
        self.assertEqual({r["tool"]: r["group"] for r in rows}, {"a": "g", "b": "g"})
        self.assertIn("a=2.0.0", by_name["a"]["targets"])
        self.assertNotIn("a=", by_name["g"]["targets"])
        self.assertNotIn("b=", by_name["a"]["targets"])

    def test_tools_moving_to_one_release_are_never_split_apart(self) -> None:
        for taken in ((), ("a",)):
            with self.subTest(taken=taken):
                bumps, rows = self.run_group(
                    ["a", "c", "b"],
                    {"a": self.MOVES["a"], "c": self.MOVES["a"], "b": self.MOVES["b"]},
                    taken,
                )
                self.assertEqual([b["name"] for b in bumps], ["g"])
                self.assertEqual({r["bump"] for r in rows}, {"g"})

    def test_mirrors_stay_together_for_every_split_reason(self) -> None:
        minor = ("1.2.0", "1.3.0")
        reasons = {
            "major": (self.MOVES["a"], {}),
            "manifestChanges": (minor, {"manifestChanges": [{"field": "f"}]}),
            "securityBypass": (minor, {"securityBypass": True}),
        }
        sources = {
            "a": {"type": "github-release", "repo": "o/a"},
            "c": {"repo": "o/a", "type": "github-release"},
        }
        for reason, (move, flag) in reasons.items():
            with self.subTest(reason=reason):
                self.flags = {"a": flag, "c": flag}
                alone, _ = self.run_group(
                    ["a", "b"], {"a": move, "b": self.MOVES["b"]}, sources=sources
                )
                self.assertIn("a", {b["name"] for b in alone})
                bumps, rows = self.run_group(
                    ["a", "c", "b"],
                    {"a": move, "c": move, "b": self.MOVES["b"]},
                    sources=sources,
                )
                self.assertEqual([b["name"] for b in bumps], ["g"])
                self.assertEqual({r["bump"] for r in rows}, {"g"})

    def test_tools_from_different_sources_still_split_at_one_version(self) -> None:
        bumps, rows = self.run_group(
            ["a", "c", "b"],
            {"a": self.MOVES["a"], "c": self.MOVES["a"], "b": self.MOVES["b"]},
            sources={"a": {"repo": "o/a"}, "c": {"repo": "o/c"}},
        )
        self.assertEqual(sorted(b["name"] for b in bumps), ["a", "c", "g"])
        self.assertEqual(
            {r["tool"]: r["bump"] for r in rows}, {"a": "a", "c": "c", "b": "g"}
        )

    def test_a_zero_major_minor_counts_as_major(self) -> None:
        bumps, _ = self.run_group(
            ["z", "b"], {"z": self.MOVES["z"], "b": self.MOVES["b"]}
        )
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


class HookTest(unittest.TestCase):
    def test_after_bump_receives_the_ready_tools(self) -> None:
        ready = [({"tool": "a", "target": "1.1"}, {"file": "f"}, [])]
        with mock.patch.object(runtime, "run") as run:
            bump.run_hooks({"afterBump": [["bash", "hook.sh"]]}, ready)
        args = run.call_args
        self.assertEqual(args.args[0], ["bash", "hook.sh"])
        self.assertEqual(
            json.loads(args.kwargs["env"]["VERSION_BUMP_READY"]),
            [{"name": "a", "version": "1.1", "tool": {"file": "f"}}],
        )

    def test_a_hook_cannot_request_an_oidc_token(self) -> None:
        show = "import json, os; print(json.dumps(dict(os.environ)))"
        oidc = dict.fromkeys(runtime.OIDC_REQUEST_VARIABLES, "secret")
        with mock.patch.dict(os.environ, {**oidc, "KEPT": "yes"}):
            seen = json.loads(
                runtime.run([sys.executable, "-c", show], env={"ADDED": "yes"})
            )
        self.assertEqual(set(oidc) & set(seen), set())
        self.assertEqual((seen["KEPT"], seen["ADDED"]), ("yes", "yes"))

    def test_no_hooks_is_a_no_op(self) -> None:
        ready = [({"tool": "a", "target": "1.1"}, {"file": "f"}, [])]
        snapshot = json.dumps(ready)
        executed: list[list[str]] = []
        with mock.patch.object(
            runtime, "run", side_effect=lambda argv, **_: executed.append(argv)
        ):
            result = bump.run_hooks({}, ready)
        self.assertIsNone(result)
        self.assertEqual(executed, [])
        self.assertEqual(json.dumps(ready), snapshot)


if __name__ == "__main__":
    unittest.main()
