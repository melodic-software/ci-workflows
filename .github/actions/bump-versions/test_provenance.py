"""Unit tests for the provenance-drop hold: a release lacking what its pin carried waits."""

from __future__ import annotations

import datetime as dt
import unittest
from typing import Any
from unittest import mock

import runtime
from sources import npm, pypi
from test_bump import DISARMED, NOW, POLICY, bump


class ProvenanceDropTest(unittest.TestCase):
    """A release lacking the provenance attestation its pin carried waits for review."""

    def setUp(self) -> None:
        lanes = mock.patch.object(bump, "unreviewed_lanes", return_value=[])
        lanes.start()
        self.addCleanup(lanes.stop)
        self.ctx = runtime.RunContext()

    def test_npm_flags_a_lost_attestation_and_not_a_gained_one(self) -> None:
        attested = {"dist": {"attestations": {"url": "u"}}}
        doc = {
            "time": {v: NOW.isoformat() for v in ("1.0.0", "1.1.0", "1.2.0")},
            "versions": {"1.0.0": attested, "1.1.0": {"dist": {}}, "1.2.0": attested},
        }
        source = {"type": "npm", "package": "p"}
        with mock.patch.object(runtime, "http_json", return_value=doc):
            rels = {
                r.version: r
                for r in bump.list_releases(source, POLICY, NOW, ctx=self.ctx)
            }
        lost = npm.provenance_changes(source, "1.0.0", rels["1.1.0"], self.ctx)
        self.assertEqual(
            lost,
            [{"field": "Provenance attestation", "old": "present", "new": "absent"}],
        )
        self.assertEqual(
            npm.provenance_changes(source, "1.1.0", rels["1.2.0"], self.ctx), []
        )
        unlisted = npm.provenance_changes(source, "0.9.0", rels["1.2.0"], self.ctx)
        self.assertEqual(
            unlisted,
            [
                {
                    "field": "Provenance attestation",
                    "old": "unknown (0.9.0 not listed)",
                    "new": "present",
                }
            ],
            "a pin the registry no longer lists cannot show what it carried",
        )

    def test_pypi_flags_fewer_attested_files_than_the_pin(self) -> None:
        def files(version: str) -> list[dict[str, Any]]:
            return [
                {
                    "filename": f"p-{version}{ext}",
                    "upload_time_iso_8601": NOW.isoformat(),
                }
                for ext in (".tar.gz", "-py3-none-any.whl")
            ]

        doc = {"releases": {v: files(v) for v in ("1.0.0", "1.1.0", "1.2.0")}}
        doc["releases"]["0.8.0"] = [{**f, "yanked": True} for f in files("0.8.0")]
        unattested = {"p-1.1.0-py3-none-any.whl"}
        simple = {
            "files": [
                {
                    "filename": f["filename"],
                    "provenance": None if f["filename"] in unattested else "u",
                }
                for v in doc["releases"].values()
                for f in v
            ]
        }
        source = {"type": "pypi", "package": "p"}

        def http_json(url: str, *_: Any) -> Any:
            return simple if "/simple/" in url else doc

        with mock.patch.object(runtime, "http_json", side_effect=http_json):
            rels = {
                r.version: r
                for r in bump.list_releases(source, POLICY, NOW, ctx=self.ctx)
            }
            lost = pypi.provenance_changes(source, "1.0.0", rels["1.1.0"], self.ctx)
            kept = pypi.provenance_changes(source, "1.0.0", rels["1.2.0"], self.ctx)
            unlisted = pypi.provenance_changes(source, "0.9.0", rels["1.2.0"], self.ctx)
            yanked = pypi.provenance_changes(source, "0.8.0", rels["1.2.0"], self.ctx)
        self.assertEqual(
            lost,
            [
                {
                    "field": "Provenance attestation",
                    "old": "2 of 2 files",
                    "new": "1 of 2 files",
                }
            ],
        )
        self.assertEqual(kept, [])
        self.assertEqual(
            unlisted,
            [
                {
                    "field": "Provenance attestation",
                    "old": "unknown (0.9.0 not listed)",
                    "new": "2 of 2 files",
                }
            ],
        )
        self.assertEqual(
            yanked,
            [
                {
                    "field": "Provenance attestation",
                    "old": "unknown (0.8.0 has no unyanked file)",
                    "new": "2 of 2 files",
                }
            ],
            "a pin whose every file is yanked cannot show what it carried",
        )

    def test_a_lost_attestation_is_never_armed(self) -> None:
        row = {
            "manifestChanges": [
                {"field": "Provenance attestation", "old": "present", "new": "absent"}
            ]
        }
        pin: dict[str, Any] = {"pr": 9, "tagCooldown": 0}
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
        self.assertEqual(
            pin["detail"],
            "the release changes Provenance attestation; waits for review",
        )


if __name__ == "__main__":
    unittest.main()
