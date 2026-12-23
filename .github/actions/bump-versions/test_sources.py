"""Unit tests for the version-bump sources: release lists, registry metadata and publisher checks."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock

import resolve
import runtime
import sources
from sources import (
    adoptium,
    dotnet_channel,
    dotnet_sdk,
    go_dev,
    goproxy,
    npm,
    nuget,
    psgallery,
    pypi,
    python_org,
)
from test_bump import NOW, POLICY, THIRD, bump, release
from test_helpers import require_non_none as _require


class ListedOncePerRunTest(unittest.TestCase):
    """Tools that name one source read its releases once per run."""

    SOURCE: ClassVar[dict[str, Any]] = {"type": "github-release", "repo": "o/tool"}
    REPLY = (
        '[{"tag_name": "1.2.0", "draft": false, "prerelease": false,'
        ' "published_at": "2026-11-01T00:00:00Z"}]'
    )

    def versions(self, source: dict[str, Any], ctx: runtime.RunContext) -> list[str]:
        return [r.version for r in bump.list_releases(source, POLICY, NOW, ctx=ctx)]

    def test_one_source_is_read_once_and_another_is_read_again(self) -> None:
        ctx = runtime.RunContext()
        reordered = dict(reversed(self.SOURCE.items()))
        with mock.patch.object(runtime, "run", return_value=self.REPLY) as run:
            self.assertEqual(self.versions(self.SOURCE, ctx), ["1.2.0"])
            self.assertEqual(self.versions(reordered, ctx), ["1.2.0"])
            self.assertEqual(run.call_count, 1)
            self.assertEqual(ctx.api_calls["rest"], 1)
            self.versions({**self.SOURCE, "perPage": 10}, ctx)
            self.assertEqual(run.call_count, 2)
            self.versions(self.SOURCE, runtime.RunContext())
            self.assertEqual(run.call_count, 3)

    def test_a_failed_read_does_not_fail_the_next_tool(self) -> None:
        ctx = runtime.RunContext()
        replies = [runtime.BumpError("HTTP 502"), self.REPLY]
        with mock.patch.object(runtime, "run", side_effect=replies):
            with self.assertRaisesRegex(bump.BumpError, "HTTP 502"):
                self.versions(self.SOURCE, ctx)
            self.assertEqual(self.versions(self.SOURCE, ctx), ["1.2.0"])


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
        rels = dotnet_channel.parse_releases(self.INDEX)
        self.assertEqual([r.version for r in rels], ["12", "11"])
        self.assertEqual(rels[0].tag, "12.0")
        self.assertEqual(rels[0].date, runtime.UNDATED)
        self.assertEqual(
            bump.release_url({"type": "dotnet-channel"}, rels[0]),
            "https://github.com/dotnet/core/blob/main/release-notes/12.0/README.md",
        )

    def test_dates_channel_by_ga_release_not_latest_patch(self) -> None:
        rels = dotnet_channel.parse_releases(self.INDEX)
        with mock.patch.object(
            runtime, "http_json", return_value=self.CHANNEL_12_DOC
        ) as fetched:
            dated = bump.date_tags({"type": "dotnet-channel"}, rels, "11")
        fetched.assert_called_once_with(
            "https://builds.dotnet.microsoft.com/dotnet/release-metadata/12.0/releases.json"
        )
        self.assertEqual(dated[0].date, dt.datetime(2026, 10, 20, tzinfo=dt.UTC))
        sel = bump.select(dated, "11", POLICY, THIRD, NOW)
        self.assertEqual(sel.cooldown, 7)
        self.assertEqual(_require(sel.chosen).version, "12")
        too_fresh = dt.datetime(2026, 10, 25, 12, tzinfo=dt.UTC)
        held = bump.select(dated, "11", POLICY, THIRD, too_fresh)
        self.assertEqual(_require(held.latest).version, "12")
        self.assertIsNone(held.chosen)

    def test_ga_date_rejects_channel_without_stable_releases(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "no dated stable releases"):
            dotnet_channel.ga_date(
                {
                    "releases": [
                        {"release-version": "12.0.0-rc.1", "release-date": "2026-10-01"}
                    ]
                },
                "12.0",
            )

    def verified(self, doc: dict[str, Any]) -> Any:
        """The newest channel's verifier once its registry check passed on doc."""
        rel = dotnet_channel.parse_releases(self.INDEX)[0]
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(runtime, "http_json", return_value=doc),
        ):
            v = bump.Verifier(
                {"source": {"type": "dotnet-channel"}}, rel, Path(tmp), POLICY
            )
            v.registry()
        return v

    def test_verifier_checks_releases_json_sha512_digests(self) -> None:
        v = self.verified(self.CHANNEL_12_DOC)
        self.assertIn("12.0 (lts): SDK 12.0.100", v.verification())
        self.assertIn("2 SHA-512 file digests", v.verification())

    def test_verifier_rejects_missing_sdk_digests(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "no SHA-512 digests"):
            self.verified({"releases": []})

    def test_null_sdks_fails_with_the_iteration_error(self) -> None:
        sdk = self.CHANNEL_12_DOC["releases"][1]["sdk"]
        doc = {"releases": [{"sdk": sdk, "sdks": None}]}
        with self.assertRaisesRegex(TypeError, "^'NoneType' object is not iterable$"):
            self.verified(doc)


class DotnetSdkTest(unittest.TestCase):
    DOC: ClassVar[dict[str, Any]] = {
        "releases": [
            {
                "release-date": "2026-12-09",
                "sdk": {"version": "11.0.101"},
                "sdks": [{"version": "11.0.101"}, {"version": "11.0.200"}],
            },
            {"release-date": "2026-11-10", "sdk": {"version": "11.0.100"}},
            {
                "release-date": "2026-10-25",
                "sdk": {"version": "11.0.100-rc.3.26522.148"},
            },
            {"release-date": "", "sdk": {"version": "11.0.99"}},
        ]
    }

    def test_lists_each_stable_sdk_dated_by_its_release(self) -> None:
        rels = dotnet_sdk.parse_releases(self.DOC, "11.0")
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
        with mock.patch.object(
            runtime, "http_json", side_effect=[index, self.DOC]
        ) as got:
            rels = bump.list_releases({"type": "dotnet-sdk"}, POLICY, NOW)
        self.assertEqual(
            got.call_args.args, ("https://example.test/11.0/releases.json",)
        )
        self.assertEqual(len(rels), 3)


class GoDevTest(unittest.TestCase):
    def test_keeps_stable_releases_undated(self) -> None:
        rels = go_dev.parse_releases(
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
        self.assertEqual(rels[0].date, runtime.UNDATED)
        self.assertEqual(
            bump.release_url({"type": "go-dev"}, rels[0]),
            "https://go.dev/doc/devel/release#go1.27.4",
        )

    def test_dates_by_the_golang_go_tag(self) -> None:
        commit = {"commit": {"committer": {"date": "2026-11-04T17:00:00Z"}}}
        rels = [bump.Release("1.27.5", "go1.27.5", runtime.UNDATED)]
        with mock.patch.object(runtime, "gh_json", return_value=commit) as got:
            dated = bump.date_tags({"type": "go-dev"}, rels, "1.27.4")
        self.assertEqual(got.call_args.args[0], "repos/golang/go/commits/go1.27.5")
        self.assertEqual(dated[0].date, dt.datetime(2026, 11, 4, 17, tzinfo=dt.UTC))


class NodejsDistTest(unittest.TestCase):
    INDEX: ClassVar[list[dict[str, Any]]] = [
        {"version": "v27.0.0-alpha.1", "date": "2026-10-20", "lts": False},
        {"version": "v26.15.0", "date": "2026-10-01", "lts": "Lithium"},
        {"version": "v25.9.0", "date": "2026-04-01", "lts": False},
        {"version": "v24.24.0", "date": "2026-10-31", "lts": "Krypton"},
        {"version": "v24.23.0", "date": "2026-10-30", "lts": "Krypton"},
        {"version": "v24.22.3-rc.1", "date": "2026-10-10", "lts": "Krypton"},
        {"version": "v24.22.0", "date": "2026-09-23", "lts": "Krypton"},
        {"version": "v24.10.0", "date": "2025-10-08", "lts": False},
    ]
    SOURCE: ClassVar[dict[str, Any]] = {"type": "nodejs-dist"}
    BASE = "https://nodejs.org/dist/v24.23.0"

    def releases(self) -> list[bump.Release]:
        with mock.patch.object(runtime, "http_json", return_value=self.INDEX) as got:
            rels = bump.list_releases(self.SOURCE, POLICY, NOW)
        got.assert_called_once_with("https://nodejs.org/dist/index.json")
        return rels

    def test_lists_only_plain_lts_versions_by_release_day(self) -> None:
        rels = self.releases()
        self.assertEqual(
            [r.version for r in rels], ["26.15.0", "24.24.0", "24.23.0", "24.22.0"]
        )
        self.assertEqual(rels[2].date, dt.datetime(2026, 10, 30, tzinfo=dt.UTC))
        self.assertEqual(
            bump.release_url(self.SOURCE, rels[2]),
            "https://nodejs.org/en/blog/release/v24.23.0",
        )

    def test_line_major_takes_the_newest_24_past_its_cooldown(self) -> None:
        tool = {**THIRD, "line": "major"}
        sel = bump.select(self.releases(), "24.21.0", POLICY, tool, NOW)
        self.assertEqual(_require(sel.latest).version, "24.24.0")
        self.assertEqual(_require(sel.chosen).version, "24.23.0")
        self.assertEqual(_require(sel.beyond_line_ready).version, "26.15.0")

    def verify(
        self, signed: int = 0, archives: dict[str, bytes] | None = None
    ) -> tuple[bump.Verifier, mock.Mock]:
        served = {
            "node-v24.23.0-linux-x64.tar.gz": b"x64",
            "node-v24.23.0-linux-arm64.tar.gz": b"arm64",
            "SHASUMS256.txt.sig": b"signature",
        }
        sums = "".join(
            f"{hashlib.sha256(data).hexdigest()}  {name}\n"
            for name, data in served.items()
        )
        served |= {"SHASUMS256.txt": sums.encode(), **(archives or {})}

        def fetch(url: str, dest: Path) -> Path:
            dest.write_bytes(served[url.removeprefix(f"{self.BASE}/")])
            return dest

        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        rel = bump.Release("24.23.0", "v24.23.0", NOW)
        verifier = bump.Verifier(
            {"source": self.SOURCE}, rel, Path(scratch.name), POLICY
        )
        gpgv = mock.Mock(return_value=mock.Mock(returncode=signed))
        with (
            mock.patch.object(runtime, "fetch", side_effect=fetch),
            mock.patch.object(runtime, "run_raw", gpgv),
        ):
            verifier.registry()
        return verifier, gpgv

    def test_checks_the_signed_sums_against_the_linux_archives(self) -> None:
        verifier, gpgv = self.verify()
        self.assertTrue(verifier.is_cryptographically_verified())
        self.assertIn(
            "matches the linux x64 and arm64 archives", verifier.verification()
        )
        command = gpgv.call_args.args[0]
        self.assertEqual(command[:2], ["gpgv", "--keyring"])
        self.assertEqual(Path(command[2]).read_bytes()[8:12], b"KBXf")

    def test_sums_without_a_release_key_signature_fail(self) -> None:
        with self.assertRaisesRegex(
            bump.BumpError,
            r"v24\.23\.0/SHASUMS256\.txt is not signed by a key in .*hex",
        ):
            self.verify(signed=2)

    def test_an_archive_the_sums_do_not_match_fails(self) -> None:
        name = "node-v24.23.0-linux-arm64.tar.gz"
        with self.assertRaisesRegex(bump.BumpError, "arm64.*does not match"):
            self.verify(archives={name: b"other"})


class AdoptiumTest(unittest.TestCase):
    ASSETS: ClassVar[list[dict[str, Any]]] = [
        {"release_name": "jdk-25.0.5.1+2", "timestamp": "2026-11-18T19:34:09Z"},
        {"release_name": "jdk-25.0.5+8", "timestamp": "2026-10-22T08:18:33Z"},
        {"release_name": "jdk8u472-b08", "timestamp": "2026-10-22T08:18:33Z"},
    ]

    def test_version_is_the_release_name_and_orders_numerically(self) -> None:
        rels = adoptium.parse_releases(self.ASSETS)
        self.assertEqual([r.version for r in rels], ["25.0.5.1+2", "25.0.5+8"])
        self.assertEqual(
            bump.release_url({"type": "adoptium"}, rels[0]),
            "https://github.com/adoptium/temurin25-binaries/releases/tag/jdk-25.0.5.1%2B2",
        )
        later = NOW + dt.timedelta(days=30)
        sel = bump.select(rels, "25.0.5+8", POLICY, THIRD, later)
        self.assertEqual(_require(sel.chosen).version, "25.0.5.1+2")

    def test_pin_round_trips_through_the_mise_format(self) -> None:
        tool = {"format": "temurin-{version}.0.LTS"}
        self.assertEqual(
            bump.pinned_version(tool, "temurin-25.0.5+8.0.LTS"), "25.0.5+8"
        )
        self.assertEqual(
            bump.fill(tool["format"], "25.0.5.1+2"), "temurin-25.0.5.1+2.0.LTS"
        )

    def test_lists_only_lts_lines(self) -> None:
        lts = {"available_lts_releases": [25]}
        with mock.patch.object(
            runtime, "http_json", side_effect=[lts, self.ASSETS]
        ) as got:
            rels = bump.list_releases({"type": "adoptium"}, POLICY, NOW)
        self.assertIn("/assets/feature_releases/25/ga?", got.call_args.args[0])
        self.assertEqual(got.call_count, 2)
        self.assertEqual(len(rels), 2)


class SourceRegistryContractTest(unittest.TestCase):
    """Unknown source types fail uniformly, and adding a source edits only one module."""

    def test_unknown_source_type_fails_with_the_same_error_at_every_step(self) -> None:
        unknown = {"type": "nonexistent-registry"}
        rel = bump.Release("1.0.0", "v1.0.0", NOW)
        errors: list[tuple[type[Exception], str]] = []

        for call in (
            lambda: bump.list_releases(unknown, POLICY, NOW),
            lambda: bump.date_tags(unknown, [rel], "0.9.0"),
            lambda: bump.release_url(unknown, rel),
        ):
            with self.assertRaises(bump.BumpError) as raised:
                call()
            errors.append((type(raised.exception), str(raised.exception)))

        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaises(bump.BumpError) as raised,
        ):
            bump.Verifier({"source": unknown}, rel, Path(tmp), POLICY).registry()
        errors.append((type(raised.exception), str(raised.exception)))

        self.assertEqual(
            len(set(errors)), 1, f"expected identical error everywhere, got {errors}"
        )
        self.assertEqual(
            errors[0], (bump.BumpError, "unknown source type nonexistent-registry")
        )

    def test_adding_a_source_type_touches_one_module_only(self) -> None:
        module_code = '''"""Synthetic single-module source type for registration test."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any

from runtime import UNDATED, RunContext
from sources.base import RegistryVerifier, Release, SourceType


@dataclass(frozen=True)
class _AcmeMeta:
    slug: str
    digest: str


def list_releases(
    source: dict[str, Any], _policy: dict[str, Any], _now: dt.datetime, _ctx: RunContext
) -> list[Release]:
    pkg = source["package"]
    return [Release("2.0.0", "v2.0.0", UNDATED, _AcmeMeta(slug=f"{pkg}-2", digest="abc123"))]


def date_release(_source: dict[str, Any], rel: Release, _ctx: RunContext) -> Release:
    return Release(rel.version, rel.tag, dt.datetime(2026, 10, 1, tzinfo=dt.UTC), rel.meta)


def release_url(_source: dict[str, Any], rel: Release) -> str:
    assert isinstance(rel.meta, _AcmeMeta)
    return f"https://acme.example/releases/{rel.meta.slug}"


def verify(_verifier: RegistryVerifier, source: dict[str, Any], rel: Release) -> str:
    assert isinstance(rel.meta, _AcmeMeta)
    return f"acme: {source['package']} {rel.version} ({rel.meta.digest})"


def changes(
    _source: dict[str, Any], current: str, rel: Release, _ctx: RunContext
) -> list[dict[str, str]]:
    return [{"field": "Channel", "old": current, "new": rel.version}]


SOURCE = SourceType(
    name="acme-test",
    list=list_releases,
    url=release_url,
    date=date_release,
    verify=verify,
    author_dated=True,
    changes=changes,
)
'''
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "acme_test.py").write_text(module_code, encoding="utf-8")
            original_path = list(sources.__path__)
            sources.__path__.append(tmp)

            def restore() -> None:
                sources.__path__[:] = original_path
                sys.modules.pop("sources.acme_test", None)
                sources.reload()

            self.addCleanup(restore)
            sources.reload()

            self.assertIn("acme-test", sources.SOURCES)
            self.assertIn("acme-test", sources.author_dated())
            self.assertEqual(
                bump.tag_cooldown([{"sourceType": "acme-test", "targetCooldown": 5}]), 5
            )

            pin_file = Path(tmp, "pin.txt")
            pin_file.write_text("version=1.0.0\n", encoding="utf-8")
            tool = {
                "class": "third-party",
                "file": str(pin_file),
                "version": {"regex": r"^version=([0-9.]+)$"},
                "source": {"type": "acme-test", "package": "widget"},
            }
            row: dict[str, Any] = {"tool": "widget"}
            run = resolve.ResolveContext(POLICY, NOW)
            edits = bump.resolve_tool(row, tool, Path(tmp) / "work", run)
            self.assertEqual(row["outcome"], "resolved")
            self.assertEqual(row["target"], "2.0.0")
            self.assertEqual(
                row["releaseUrl"], "https://acme.example/releases/widget-2"
            )
            self.assertEqual(row["verification"], "acme: widget 2.0.0 (abc123)")
            self.assertEqual(
                row["manifestChanges"],
                [{"field": "Channel", "old": "1.0.0", "new": "2.0.0"}],
            )
            self.assertEqual(len(edits or []), 1)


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
        rels = pypi.parse_releases(doc)
        self.assertEqual([r.version for r in rels], ["1.0.0"])
        self.assertEqual(rels[0].date, dt.datetime(2026, 10, 1, tzinfo=dt.UTC))

    def test_goproxy_case_encodes_upper_case(self) -> None:
        self.assertEqual(
            goproxy.module_path("github.com/BurntSushi/toml"),
            "github.com/!burnt!sushi/toml",
        )

    def test_goproxy_keeps_release_tags_only(self) -> None:
        rels = goproxy.parse_versions(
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
        rels = nuget.parse_releases(pages)
        self.assertEqual([r.version for r in rels], ["10.0.13"])
        self.assertEqual(rels[0].date.year, 2026)

        nupkg_bytes = b"nuget bytes"
        expected_hash = base64.b64encode(hashlib.sha512(nupkg_bytes).digest()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            nupkg = Path(tmp, "pkg.nupkg")
            nupkg.write_bytes(nupkg_bytes)
            v = bump.Verifier(
                {"source": {"type": "nuget", "package": "Foo"}},
                rels[0],
                Path(tmp),
                POLICY,
            )
            with (
                mock.patch.object(
                    runtime,
                    "http_json",
                    return_value={
                        "packageHash": expected_hash,
                        "packageHashAlgorithm": "SHA512",
                    },
                ) as cat,
                mock.patch.object(v, "download", return_value=nupkg) as dl,
            ):
                v.registry()
        cat.assert_called_once_with("https://example.test/10.0.13.json")
        dl.assert_called_once_with("https://example.test/10.0.13.nupkg")
        self.assertIn(
            "NuGet: the .nupkg matches its catalog SHA512 packageHash", v.verification()
        )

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
        self.assertEqual([r.version for r in npm.parse_releases(doc)], ["1.0.0"])

    def test_psgallery_skips_prerelease_and_unlisted(self) -> None:
        nupkg_bytes = b"psgallery bytes"
        pkg_hash = base64.b64encode(hashlib.sha512(nupkg_bytes).digest()).decode()

        def entry(version: str, published: str, pre: str = "false") -> str:
            return (
                "<entry><m:properties>"
                f"<d:Version>{version}</d:Version><d:NormalizedVersion>{version}</d:NormalizedVersion>"
                f"<d:IsPrerelease>{pre}</d:IsPrerelease><d:Published>{published}</d:Published>"
                f"<d:PackageHash>{pkg_hash}</d:PackageHash><d:PackageHashAlgorithm>SHA512</d:PackageHashAlgorithm>"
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
        rels, nxt = psgallery.parse_page(xml)
        self.assertEqual([r.version for r in rels], ["6.2.0"])
        self.assertEqual(rels[0].date.tzinfo, dt.UTC)
        self.assertEqual(nxt, "https://example.test/page2")

        with tempfile.TemporaryDirectory() as tmp:
            nupkg = Path(tmp, "mod.nupkg")
            nupkg.write_bytes(nupkg_bytes)
            v = bump.Verifier(
                {"source": {"type": "psgallery", "package": "Pester"}},
                rels[0],
                Path(tmp),
                POLICY,
            )
            with mock.patch.object(v, "download", return_value=nupkg):
                v.registry()
        self.assertIn(
            "PSGallery: the .nupkg matches its SHA512 PackageHash", v.verification()
        )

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
        self.assertEqual(python_org.uv_cpython_builds(meta), {"3.14.10": 2})


class RegistryIntegrityTest(unittest.TestCase):
    def test_nupkg_hash(self) -> None:
        data = b"nupkg bytes"
        good = base64.b64encode(hashlib.sha512(data).digest()).decode()
        self.assertTrue(runtime.nupkg_hash_matches(data, good, "SHA512"))
        self.assertFalse(runtime.nupkg_hash_matches(b"other", good, "SHA512"))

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
            runtime.run([*ec, "-out", str(key)])
            pem = runtime.run(["openssl", "ec", "-in", str(key), "-pubout"])
            spki = "".join(ln for ln in pem.splitlines() if not ln.startswith("-----"))
            integrity = (
                "sha512-" + base64.b64encode(hashlib.sha512(b"tgz").digest()).decode()
            )
            msg.write_bytes(npm.signed_message("pkg", "1.0.0", integrity))
            runtime.run(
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
            tool = {"source": {"type": "npm", "package": "pkg"}}

            def npm_release(version: str, dist: dict[str, Any]) -> sources.Release:
                return npm.parse_releases(
                    {
                        "time": {version: NOW.isoformat()},
                        "versions": {version: {"dist": dist}},
                    }
                )[0]

            rel = npm_release("1.0.0", dist)
            verifier = bump.Verifier(tool, rel, work, policy)
            verifier.registry()
            self.assertIn(
                "registry signature verified against k1", verifier.verification()
            )

            other = npm_release("1.0.1", dist)
            with self.assertRaises(bump.BumpError):
                bump.Verifier(tool, other, work, policy).registry()

            unknown_dist = {**dist, "signatures": [{"keyid": "k2", "sig": "AA=="}]}
            unknown_rel = npm_release("1.0.0", unknown_dist)
            with self.assertRaises(bump.BumpError):
                bump.Verifier(tool, unknown_rel, work, policy).registry()


class OciTest(unittest.TestCase):
    OK = "HTTP/2 200\r\nDocker-Content-Digest: sha256:" + "a" * 64 + "\r\n\r\n"
    CHALLENGE = (
        "HTTP/2 401\r\n"
        'www-authenticate: Bearer realm="https://auth.example/token",'
        'service="registry.example",scope="repository:o/i:pull"\r\n\r\n'
    )

    def test_digest_without_auth(self) -> None:
        with mock.patch.object(runtime, "run", return_value=self.OK) as run:
            digest = bump.oci_digest("mcr.microsoft.com/dotnet/x", "1.0.0")
        self.assertEqual(digest, "sha256:" + "a" * 64)
        self.assertEqual(
            run.call_args.args[0][-1],
            "https://mcr.microsoft.com/v2/dotnet/x/manifests/1.0.0",
        )

    def test_bearer_flow_and_missing_tag(self) -> None:
        with (
            mock.patch.object(
                runtime, "run", side_effect=[self.CHALLENGE, self.OK]
            ) as run,
            mock.patch.object(runtime, "http_json", return_value={"token": "t"}) as tok,
        ):
            digest = bump.oci_digest("registry.example/o/i", "1.0.0")
        self.assertEqual(digest, "sha256:" + "a" * 64)
        self.assertEqual(
            tok.call_args.args[0],
            "https://auth.example/token?service=registry.example&scope=repository%3Ao%2Fi%3Apull",
        )
        self.assertIn("Authorization: Bearer t", run.call_args.args[0])
        missing = "HTTP/2 404\r\n\r\n"
        with mock.patch.object(runtime, "run", return_value=missing):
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
            with mock.patch.object(runtime, "run") as run:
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
                mock.patch.object(runtime, "run_raw", return_value=proc),
                mock.patch.object(runtime, "fetch", side_effect=fake_fetch),
                mock.patch.object(runtime, "run"),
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


if __name__ == "__main__":
    unittest.main()
