"""Unit tests for the winget-pkgs source: manifests, rate limits, deferred outcomes and manifest changes."""

from __future__ import annotations

import contextlib
import datetime as dt
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any
from unittest import mock

import pins
import prepare
import resolve as resolve_mod
import runtime
import sources
from sources import winget_pkgs
from test_bump import DISARMED, NOW, POLICY, SCRIPT, bump, init_temp_git_repo

WINGET = SCRIPT.parent / "fixtures" / "winget"
EACH_YAML: dict[str, Any] = {
    "file": str(WINGET / "records.yaml"),
    "each": ".packages.windows.winget",
    "key": "id",
    "version": "version",
    "source": {"type": "winget-pkgs"},
    "group": "winget-user",
}
"""The winget records fixture as an each: entry (test_each.EachTest)."""
JQ = {"type": "winget-pkgs", "package": "jqlang.jq"}
JQ_182_DATE = dt.datetime(2026, 6, 20, 16, 0, 43, tzinfo=dt.UTC)
JQ_182_CDN = "https://cdn.winget.microsoft.com/cache/manifests/j/jqlang/jq/1.8.2/16cd"
JQ_181_CDN = "https://cdn.winget.microsoft.com/cache/manifests/j/jqlang/jq/1.8.1/16cd"
INDEX_SCHEMA = (
    (
        "CREATE TABLE [metadata]([name] TEXT PRIMARY KEY NOT NULL, [value] TEXT NOT NULL)"
        " WITHOUT ROWID"
    ),
    "CREATE TABLE [ids](rowid INTEGER PRIMARY KEY, [id] TEXT NOT NULL)",
    "CREATE TABLE [versions](rowid INTEGER PRIMARY KEY, [version] TEXT NOT NULL)",
    (
        "CREATE TABLE [pathparts](rowid INTEGER PRIMARY KEY, [parent] INT64,"
        " [pathpart] TEXT NOT NULL)"
    ),
    (
        "CREATE TABLE [manifest](rowid INTEGER PRIMARY KEY, [id] INT64 NOT NULL,"
        " [name] INT64 NOT NULL, [moniker] INT64 NOT NULL, [version] INT64 NOT NULL,"
        " [channel] INT64 NOT NULL, [pathpart] INT64 NOT NULL, hash BLOB,"
        " arp_min_version INT64, arp_max_version INT64)"
    ),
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
    path = WINGET / "cdn" / url.removeprefix(f"{winget_pkgs.WINGET_CDN}/")
    if not path.exists():
        raise bump.BumpError(
            f"curl -fsSL failed (22): curl: (22) The requested URL returned error: 404 {url}"
        )
    return path.read_bytes().replace(b"\n", b"\r\n")


def winget_commit(
    date: str, *, email: str = "noreply@github.com", verified: bool = True
) -> dict[str, Any]:
    """One winget-pkgs commit as the commits API lists it; by default GitHub's squash commit."""
    return {
        "sha": "0" * 40,
        "commit": {
            "committer": {"email": email, "date": date},
            "verification": {"verified": verified},
        },
    }


def winget_api(path: str, **_kwargs: Any) -> tuple[int, dict[str, str], str]:
    """Recorded winget-pkgs REST response: jq 1.8.2's folder commits."""
    if "path=manifests/j/jqlang/jq/1.8.2&" in path:
        return 200, {}, json.dumps(winget_fixture("commits-jqlang.jq-1.8.2.json"))
    raise AssertionError(f"unexpected API path {path}")


REAL_RUN_RAW = runtime.run_raw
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
    if url != winget_pkgs.WINGET_INDEX:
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
        digest_hex = (hashes or {}).get(path, sha)
        if not isinstance(digest_hex, str):
            raise TypeError(f"expected hex digest string for {path}")
        con.execute(
            "INSERT INTO manifest VALUES (?, ?, 0, 0, ?, 0, ?, ?, NULL, NULL)",
            (n, ids[package], n, parent, bytes.fromhex(digest_hex)),
        )
    con.commit()
    con.close()
    with zipfile.ZipFile(dest, "w") as msix:
        msix.write(db, "Public/index.db")
    db.unlink()
    return dest


class WingetCase(unittest.TestCase):
    """Per-test RunContext with faked index download and no real waiting; no global reset needed."""

    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)
        self.ctx = runtime.RunContext()
        self.served: dict[str, bytes] = {}
        self.hashes: dict[str, str] = {}
        self.fetch = self.enterContext(
            mock.patch.object(runtime, "fetch", side_effect=self.cdn_fetch)
        )
        self.sleep = self.enterContext(mock.patch.object(winget_pkgs.time, "sleep"))

    def cdn_fetch(self, url: str, dest: Path) -> Path:
        """The index or a manifest from the winget CDN, as a test serves or as recorded."""
        if url == winget_pkgs.WINGET_INDEX:
            return winget_index_fetch(url, dest, hashes=self.hashes)
        path = url.removeprefix(f"{winget_pkgs.WINGET_CDN}/")
        dest.write_bytes(self.served[path] if path in self.served else winget_cdn(url))
        return dest

    def serve(self, version: str, text: str) -> None:
        """Serve jq's manifest at `version` as `text`, the index recording its SHA256."""
        path = f"manifests/j/jqlang/jq/{version}/16cd"
        self.served[path] = text.encode("utf-8")
        self.hashes[path] = hashlib.sha256(self.served[path]).hexdigest()

    def recorded(self, version: str) -> str:
        return winget_cdn(
            f"{winget_pkgs.WINGET_CDN}/manifests/j/jqlang/jq/{version}/16cd"
        ).decode()

    def jq_release(
        self, version: str = "1.8.2", ctx: runtime.RunContext | None = None
    ) -> sources.Release:
        rels = bump.list_releases(JQ, POLICY, NOW, ctx=ctx or runtime.RunContext())
        return next(r for r in rels if r.version == version)


class WingetSourceTest(WingetCase):
    """The winget-pkgs source on responses recorded from microsoft/winget-pkgs."""

    def test_package_folder_maps_id_dots_to_path_segments(self) -> None:
        self.assertEqual(winget_pkgs.package_dir("jqlang.jq"), "manifests/j/jqlang/jq")
        self.assertEqual(winget_pkgs.package_dir("7zip.7zip"), "manifests/7/7zip/7zip")
        self.assertEqual(
            winget_pkgs.package_dir("Microsoft.DotNet.SDK.11"),
            "manifests/m/Microsoft/DotNet/SDK/11",
        )

    def test_lists_each_indexed_version_undated_without_a_github_request(self) -> None:
        with mock.patch.object(runtime, "gh_response") as gh:
            rels = bump.list_releases(JQ, POLICY, NOW, ctx=self.ctx)
        gh.assert_not_called()
        self.assertEqual(
            [r.version for r in rels],
            ["1.6", "1.7", "1.7.1", "1.8.0", "1.8.1", "1.8.2"],
        )
        self.assertEqual({r.date for r in rels}, {runtime.UNDATED})
        self.assertEqual(
            bump.release_url(JQ, rels[-1]),
            "https://github.com/microsoft/winget-pkgs/tree/master/manifests/j/jqlang/jq/1.8.2",
        )

    def test_the_index_is_downloaded_once_per_run(self) -> None:
        tray = {"type": "winget-pkgs", "package": "5mdt.WinGoDarkTray"}
        with contextlib.redirect_stderr(io.StringIO()):
            bump.list_releases(JQ, POLICY, NOW, ctx=self.ctx)
            bump.list_releases(tray, POLICY, NOW, ctx=self.ctx)
        self.assertEqual(self.fetch.call_count, 1)

    def test_separate_runs_do_not_share_winget_state(self) -> None:
        ctx1, ctx2 = runtime.RunContext(), runtime.RunContext()
        bump.list_releases(JQ, POLICY, NOW, ctx=ctx1)
        bump.list_releases(JQ, POLICY, NOW, ctx=ctx2)
        self.assertEqual(self.fetch.call_count, 2)

    def test_drops_a_non_numeric_version_and_logs_why(self) -> None:
        source = {"type": "winget-pkgs", "package": "5mdt.WinGoDarkTray"}
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rels = bump.list_releases(source, POLICY, NOW, ctx=self.ctx)
        self.assertEqual([r.version for r in rels], ["2.2.0", "2.3.0", "2.3.1"])
        logged = [json.loads(line) for line in err.getvalue().splitlines()]
        self.assertEqual(
            [(e["version"], e["reason"]) for e in logged],
            [("v2.0.0", "not dotted-numeric")],
        )

    def test_a_package_missing_from_the_index_fails(self) -> None:
        source = {"type": "winget-pkgs", "package": "No.Such.Package"}
        with self.assertRaisesRegex(bump.BumpError, "No.Such.Package is not in"):
            bump.list_releases(source, POLICY, NOW, ctx=self.ctx)

    def test_an_index_older_than_a_week_fails(self) -> None:
        written = int(NOW.timestamp()) - 8 * 86400

        def stale(url: str, dest: Path) -> Path:
            return winget_index_fetch(url, dest, written)

        self.fetch.side_effect = stale
        with self.assertRaisesRegex(bump.BumpError, "more than 7 days"):
            bump.list_releases(JQ, POLICY, NOW, ctx=self.ctx)

    def test_dates_a_version_by_its_folders_first_commit_once_per_folder(self) -> None:
        rels = bump.list_releases(JQ, POLICY, NOW, ctx=self.ctx)
        pin = next(r for r in rels if r.version == "1.8.1")
        new = next(r for r in rels if r.version == "1.8.2")
        with mock.patch.object(runtime, "gh_response", side_effect=winget_api) as gh:
            dated = bump.date_tags(JQ, [pin, new], "1.8.1", ctx=self.ctx)
            again = bump.date_tags(JQ, [pin, new], "1.8.1", ctx=self.ctx)
        self.assertEqual(gh.call_count, 1)
        self.assertEqual(
            gh.call_args.args[0],
            "repos/microsoft/winget-pkgs/commits?path=manifests/j/jqlang/jq/1.8.2"
            "&sha=master&per_page=100&page=1",
        )
        self.assertEqual(
            dated[1].date, JQ_182_DATE, "the 'New version' commit, not the later edit"
        )
        self.assertEqual(again[1].date, JQ_182_DATE)
        self.assertEqual(dated[0].date, runtime.UNDATED, "the pin itself is not dated")
        self.assertNotIn(
            "winget-pkgs",
            sources.author_dated(),
            "GitHub dates the squash commit, so auto-merge waits no second cooldown",
        )

    def test_a_first_commit_github_did_not_make_and_sign_leaves_the_version_undated(
        self,
    ) -> None:
        new = self.jq_release("1.8.2", ctx=self.ctx)
        pushed = winget_commit("2026-01-02T03:04:05Z", email="someone@example.com")
        unsigned = winget_commit("2026-01-02T03:04:05Z", verified=False)
        for commit in (pushed, unsigned):
            with (
                self.subTest(commit=commit["commit"]),
                mock.patch.object(
                    runtime, "gh_response", return_value=(200, {}, json.dumps([commit]))
                ),
            ):
                dated = bump.date_tags(JQ, [new], "1.8.1", ctx=runtime.RunContext())
                self.assertEqual(
                    dated[0].date, runtime.UNDATED, "it never ages past its cooldown"
                )

    def test_a_full_commit_page_reads_the_next_for_the_first_commit(self) -> None:
        newer = winget_commit("2026-08-01T00:00:00Z")
        first = winget_commit("2026-01-02T03:04:05Z")
        new = self.jq_release("1.8.2", ctx=self.ctx)
        pages: list[Response] = [
            (200, {}, json.dumps([newer] * 100)),
            (200, {}, json.dumps([first])),
        ]
        with mock.patch.object(runtime, "gh_response", side_effect=pages) as gh:
            dated = bump.date_tags(JQ, [new], "1.8.1", ctx=self.ctx)
        self.assertEqual(gh.call_count, 2)
        self.assertTrue(gh.call_args.args[0].endswith("&page=2"))
        self.assertEqual(dated[0].date, dt.datetime(2026, 1, 2, 3, 4, 5, tzinfo=dt.UTC))

    def test_release_url_is_the_version_folder(self) -> None:
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        self.assertEqual(
            bump.release_url(JQ, rel),
            "https://github.com/microsoft/winget-pkgs/tree/master/manifests/j/jqlang/jq/1.8.2",
        )

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_verify_records_every_installers_sha256(self) -> None:
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        with tempfile.TemporaryDirectory() as tmp:
            v = bump.Verifier({"source": JQ}, rel, Path(tmp), POLICY, ctx=self.ctx)
            v.registry()
        self.assertIn("winget-pkgs: 3 installers", v.verification())

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_verify_rejects_an_installer_without_a_sha256(self) -> None:
        unhashed = re.sub(
            r"(?m)^  InstallerSha256: 083B.*\n", "", self.recorded("1.8.2")
        )
        self.serve("1.8.2", unhashed)
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(bump.BumpError, "InstallerSha256"),
        ):
            bump.Verifier(
                {"source": JQ}, rel, Path(tmp), POLICY, ctx=self.ctx
            ).registry()

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_a_manifest_whose_bytes_miss_the_index_sha256_is_rejected(self) -> None:
        path = "manifests/j/jqlang/jq/1.8.2/16cd"
        self.served[path] = (
            self.recorded("1.8.2").replace("jq-windows", "jq-evil").encode()
        )
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(
                bump.BumpError,
                "the source index records"
                " ba6772d4eb758301073250303826642046012af9120eac5a61d6a73055210c42",
            ),
        ):
            bump.Verifier(
                {"source": JQ}, rel, Path(tmp), POLICY, ctx=self.ctx
            ).registry()

    def test_a_manifest_is_read_from_the_cdn_path_the_index_records(self) -> None:
        with mock.patch.object(
            runtime, "run", return_value='{"ManifestType": "merged"}'
        ):
            winget_pkgs.load_manifest("jqlang.jq", "1.8.2", self.ctx)
        self.assertEqual(self.fetch.call_args_list[-1].args[0], JQ_182_CDN)

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_an_added_installer_is_a_manifest_change(self) -> None:
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        self.assertEqual(
            winget_pkgs.winget_changes(JQ, "1.8.1", rel, self.ctx), MANIFEST_CHANGES
        )
        self.assertEqual(winget_pkgs.winget_changes(JQ, "1.8.2", rel, self.ctx), [])

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_type_scope_host_and_publisher_changes_are_each_reported(self) -> None:
        self.serve(
            "1.8.2",
            self.recorded("1.8.2")
            .replace("InstallerType: portable", "InstallerType: zip\r\nScope: user")
            .replace(
                "https://github.com/jqlang/jq/releases", "https://dl.example.org/jq"
            )
            .replace("Publisher: jqlang", "Publisher: Someone Else"),
        )
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        changes = winget_pkgs.winget_changes(JQ, "1.8.1", rel, self.ctx)
        self.assertEqual(
            changes,
            [
                {"field": "InstallerType", "old": "portable", "new": "zip"},
                {"field": "Scope", "old": "none", "new": "user"},
                {
                    "field": "Installer URL host",
                    "old": "github.com",
                    "new": "dl.example.org",
                },
                {"field": "Publisher", "old": "jqlang", "new": "Someone Else"},
                *MANIFEST_CHANGES,
            ],
        )

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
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
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        changes = winget_pkgs.winget_changes(JQ, "1.8.1", rel, self.ctx)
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
            mock.patch.object(runtime, "run") as run,
            mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
        ):
            bump.arm_auto_merge(pin, [row], "o/r", {"sha": "a" * 40, "date": now})
        run.assert_not_called()
        run_raw.assert_called_once()
        self.assertIn("--disable-auto", run_raw.call_args.args[0])
        self.assertFalse(pin["autoMerge"])

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_same_architecture_installers_reordered_is_no_change(self) -> None:
        user = (
            "- Architecture: x64\n  Scope: user\n  InstallerUrl: https://h.test/a.exe\n"
        )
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
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        self.assertEqual(winget_pkgs.winget_changes(JQ, "1.8.1", rel, self.ctx), [])

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_a_locked_version_gone_from_the_index_counts_as_changed(self) -> None:
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        changes = winget_pkgs.winget_changes(JQ, "1.5", rel, self.ctx)
        self.assertEqual([c["field"] for c in changes], ["Manifest"])
        self.assertIn("1.5 unreadable: jqlang.jq 1.5 is not in", changes[0]["old"])

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_resolving_a_winget_record_plans_its_edit_and_flags_the_change(
        self,
    ) -> None:
        tool = bump.expand_each({"w": {**EACH_YAML, "where": {"updates": "lock"}}})[
            "w/jqlang.jq"
        ]
        row: dict[str, Any] = {"tool": "w/jqlang.jq"}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(runtime, "run_raw", side_effect=gh_include(winget_api)),
        ):
            run = resolve_mod.ResolveContext(POLICY, NOW, ctx=self.ctx)
            edits = bump.resolve_tool(row, tool, Path(tmp), run)
        self.assertEqual(
            self.ctx.api_calls["rest"],
            1,
            "one REST read: the one version above the pin",
        )
        self.assertEqual(
            sorted(c.args[0] for c in self.fetch.call_args_list),
            [JQ_181_CDN, JQ_182_CDN, winget_pkgs.WINGET_INDEX],
            "the index and one CDN manifest per version read, none from GitHub",
        )
        self.assertEqual(row["outcome"], "resolved")
        self.assertEqual(
            row["edits"],
            [
                {
                    "path": ".packages.windows.winget[0].version",
                    "old": "1.8.1",
                    "new": "1.8.2",
                }
            ],
        )
        self.assertEqual(len(edits or []), 1)
        self.assertEqual(row["manifestChanges"], MANIFEST_CHANGES)

    def test_gh_api_calls_are_counted(self) -> None:
        with mock.patch.object(runtime, "run", return_value="[]"):
            runtime.gh_json("repos/o/r/tags", ctx=self.ctx)
            runtime.gh_json("repos/o/r/tags", ctx=self.ctx)
        self.assertEqual(self.ctx.api_calls["rest"], 2)

    @unittest.skipUnless(
        shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)"
    )
    def test_a_record_at_the_newest_version_makes_no_github_request(self) -> None:
        tool = bump.expand_each({"w": {**EACH_YAML, "where": {"updates": "lock"}}})[
            "w/jqlang.jq"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "records.yaml")
            pinned = Path(tool["file"]).read_text(encoding="utf-8")
            file.write_text(pinned.replace("1.8.1", "1.8.2"), encoding="utf-8")
            row: dict[str, Any] = {"tool": "w/jqlang.jq"}
            run = resolve_mod.ResolveContext(POLICY, NOW, ctx=self.ctx)
            bump.resolve_tool(row, {**tool, "file": str(file)}, Path(tmp), run)
        self.assertEqual(self.ctx.api_calls["rest"], 0)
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
            runtime, "run_raw", side_effect=throttled(limited, (200, {}, "[]"))
        ):
            self.assertEqual(winget_pkgs.winget_rest(COMMITS, self.ctx), [])
        self.assertIn(mock.call(7.0), self.sleep.call_args_list)

    def test_an_exhausted_primary_limit_waits_until_its_reset(self) -> None:
        reset = {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1000090"}
        limited = (403, reset, '{"message":"API rate limit exceeded"}')
        with (
            mock.patch.object(
                runtime, "run_raw", side_effect=throttled(limited, (200, {}, "[]"))
            ),
            mock.patch.object(winget_pkgs.time, "time", return_value=1000000.0),
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)
        self.assertIn(mock.call(90.0), self.sleep.call_args_list)

    def test_a_limit_without_headers_waits_a_minute_then_doubles_then_defers(
        self,
    ) -> None:
        err = io.StringIO()
        with (
            mock.patch.object(
                runtime, "run_raw", side_effect=throttled(SECONDARY_LIMIT)
            ) as gh,
            contextlib.redirect_stderr(err),
            self.assertRaisesRegex(bump.RateLimitedError, "HTTP 429"),
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)
        self.assertEqual(gh.call_count, 3, "the first request and two retries")
        waits = [c.args[0] for c in self.sleep.call_args_list if c.args[0] >= 60]
        self.assertEqual(waits, [60.0, 120.0])
        self.assertTrue(json.loads(err.getvalue().splitlines()[-1])["deferred"])

    def test_after_a_deferral_no_further_request_is_sent(self) -> None:
        with (
            mock.patch.object(
                runtime, "run_raw", side_effect=throttled(SECONDARY_LIMIT)
            ) as gh,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaises(bump.RateLimitedError):
                winget_pkgs.winget_rest(COMMITS, self.ctx)
            sent = gh.call_count
            with self.assertRaises(bump.RateLimitedError):
                winget_pkgs.winget_rest(COMMITS.replace("1.8.2", "1.8.1"), self.ctx)
        self.assertEqual(gh.call_count, sent)

    def test_deferral_in_one_run_does_not_affect_a_fresh_run(self) -> None:
        with (
            mock.patch.object(
                runtime, "run_raw", side_effect=throttled(SECONDARY_LIMIT)
            ),
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(bump.RateLimitedError),
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)
        fresh = runtime.RunContext()
        with mock.patch.object(
            runtime, "run_raw", side_effect=throttled((200, {}, "[]"))
        ):
            self.assertEqual(winget_pkgs.winget_rest(COMMITS, fresh), [])

    def test_a_wait_past_the_run_budget_defers_without_sleeping_it(self) -> None:
        limited = (429, {"Retry-After": "3600"}, "{}")
        with (
            mock.patch.object(runtime, "run_raw", side_effect=throttled(limited)) as gh,
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(bump.RateLimitedError),
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)
        self.assertEqual(gh.call_count, 1)
        self.assertNotIn(mock.call(3600.0), self.sleep.call_args_list)

    def test_reads_are_spaced_a_second_apart(self) -> None:
        with mock.patch.object(
            runtime, "run_raw", side_effect=throttled((200, {}, "[]"))
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)
            winget_pkgs.winget_rest(COMMITS, self.ctx)
        self.assertGreater(self.sleep.call_args_list[-1].args[0], 0.9)

    def test_a_not_found_is_a_failure_not_a_rate_limit(self) -> None:
        missing: Response = (404, {}, '{"message":"Not Found"}')
        with (
            mock.patch.object(runtime, "run_raw", side_effect=throttled(missing)),
            self.assertRaisesRegex(bump.BumpError, "HTTP 404"),
        ):
            winget_pkgs.winget_rest(COMMITS, self.ctx)

    def test_a_manifest_429_past_curls_retries_defers_the_rest_of_the_run(self) -> None:
        def limited(url: str, dest: Path) -> Path:
            if url == winget_pkgs.WINGET_INDEX:
                return winget_index_fetch(url, dest)
            raise bump.BumpError(
                "curl -fsSL --connect-timeout failed (22): curl: (22) The requested URL"
                " returned error: 429"
            )

        self.fetch.side_effect = limited
        rel = self.jq_release("1.8.2", ctx=self.ctx)
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(runtime, "run_raw") as gh,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaisesRegex(bump.RateLimitedError, "HTTP 429"):
                bump.Verifier(
                    {"source": JQ}, rel, Path(tmp), POLICY, ctx=self.ctx
                ).registry()
            with self.assertRaises(bump.RateLimitedError):
                winget_pkgs.winget_rest(COMMITS, self.ctx)
        gh.assert_not_called()

    def test_a_manifest_404_stays_a_failure(self) -> None:
        with self.assertRaisesRegex(bump.BumpError, "404"):
            winget_pkgs.load_manifest("jqlang.jq", "1.8.0", self.ctx)

    def test_gh_include_output_parses_to_status_headers_and_body(self) -> None:
        stdout = (
            "HTTP/2.0 404 Not Found\nContent-Type: application/json; charset=utf-8\n"
            "X-Ratelimit-Remaining: 4222\n\n"
            '{"message":"Not Found","status":"404"}'
        )
        proc = mock.Mock(returncode=1, stdout=stdout, stderr="gh: Not Found (HTTP 404)")
        with mock.patch.object(runtime, "run_raw", return_value=proc):
            status, headers, body = runtime.gh_response("repos/o/r/contents/x")
        self.assertEqual(status, 404)
        self.assertEqual(headers["x-ratelimit-remaining"], "4222")
        self.assertEqual(json.loads(body)["message"], "Not Found")


@unittest.skipUnless(shutil.which("yq"), "needs yq (bump-versions/install-tools.sh)")
class DeferredOutcomeTest(WingetCase):
    """A rate limit that outlasts the backoff defers the record; other errors still fail it."""

    def prepare(self, response: tuple[int, dict[str, str], str]) -> dict[str, Any]:
        tools = bump.expand_each({"w": {**EACH_YAML, "where": {"updates": "lock"}}})
        jq = {"w/jqlang.jq": tools["w/jqlang.jq"]}
        with (
            tempfile.TemporaryDirectory() as out,
            mock.patch.object(runtime, "run_raw", side_effect=throttled(response)),
            contextlib.redirect_stderr(io.StringIO()),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            hooks = prepare.PrepareHooks(bot_prs=lambda _: [])
            run = prepare.PrepareContext(
                POLICY, NOW, Path(out), dry_run=True, hooks=hooks
            )
            _, rows = bump.prepare_bump("jq", list(jq), jq, run)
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


class ChangedManifestTest(unittest.TestCase):
    """A bump whose installer manifest changed leaves its group and waits for review."""

    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)

    def prepare(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        names = ["w/jqlang.jq", "w/MikeFarah.yq"]
        tools = {
            n: {
                "class": "third-party",
                "file": "f",
                "source": {"type": "winget-pkgs", "package": n.removeprefix("w/")},
            }
            for n in names
        }

        def resolve(row: dict[str, Any], *_: Any, **__: Any) -> list[pins.PinEdit]:
            row["current"], row["target"] = "1.8.1", "1.8.2"
            if row["tool"] == "w/jqlang.jq":
                row["manifestChanges"] = MANIFEST_CHANGES
            return [
                pins.PinEdit(
                    pins.YqLinePin(Path("f"), row["tool"]), "1.8.1", "1.8.2", 1
                )
            ]

        with tempfile.TemporaryDirectory() as tmp:
            hooks = prepare.PrepareHooks(resolve_tool=resolve, bot_prs=lambda _: [])
            run = prepare.PrepareContext(
                {"tools": tools}, NOW, Path(tmp), dry_run=True, hooks=hooks
            )
            return bump.prepare_bump("w", names, tools, run)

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
            head = init_temp_git_repo(Path(tmp))
            git = ["git", "-C", tmp]
            for branch in branches:
                runtime.run([*git, "check-ref-format", "--branch", branch])
                runtime.run([*git, "update-ref", f"refs/heads/{branch}", head])
            listed = runtime.run(
                [
                    *git,
                    "for-each-ref",
                    "--format=%(refname:short)",
                    "refs/heads/version-bump",
                ]
            )
            self.assertEqual(sorted(listed.split()), branches)

    def test_two_units_on_one_branch_fail_the_policy_load(self) -> None:
        clash = {
            "cooldownDays": POLICY["cooldownDays"],
            "tools": {"w/jqlang.jq": {"file": "f"}, "w--jqlang.jq": {"file": "f"}},
        }
        with (
            mock.patch.object(runtime, "yq_json", return_value=clash),
            self.assertRaisesRegex(
                SystemExit, r"w--jqlang\.jq.*w/jqlang\.jq.*version-bump/w--jqlang\.jq"
            ),
        ):
            bump.load_policy(Path("policy.yaml"))
        grouped = {
            "cooldownDays": POLICY["cooldownDays"],
            "tools": {
                "g": {"file": "f", "group": "g"},
                "a": {"file": "f", "group": "g"},
            },
        }
        with mock.patch.object(runtime, "yq_json", return_value=grouped):
            self.assertEqual(
                set(bump.load_policy(Path("policy.yaml"))["tools"]), {"g", "a"}
            )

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
                mock.patch.object(runtime, "run") as run,
                mock.patch.object(runtime, "run_raw", return_value=DISARMED) as run_raw,
            ):
                bump.arm_auto_merge(pin, [row], "o/r", {"sha": "a" * 40, "date": now})
            self.assertEqual(pin["autoMerge"], armed)
            if not armed:
                run.assert_not_called()
                run_raw.assert_called_once()
                self.assertIn("--disable-auto", run_raw.call_args.args[0])
                self.assertIn(
                    "the release changes Installer count, Installers", pin["detail"]
                )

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
        plain = bump.pr_body(
            {"paths": ["f"], "targets": "t"}, unchanged, "url", "p", []
        )
        self.assertNotIn("| Tool | Field | Old | New |", plain)


if __name__ == "__main__":
    unittest.main()
