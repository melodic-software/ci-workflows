from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import pins
from sources import pypi
from test_bump import NOW, POLICY, bump


class PinHashesTest(unittest.TestCase):
    def test_pypi_writes_the_hash_of_every_live_file_beside_the_version(self) -> None:
        def file(name: str, digit: str, *, yanked: bool = False) -> dict[str, Any]:
            return {
                "filename": name,
                "digests": {"sha256": digit * 64},
                "upload_time_iso_8601": "2026-10-01T00:00:00Z",
                "yanked": yanked,
            }

        files = [
            file("p-1.1.0.whl", "b"),
            file("p-1.1.0.tar.gz", "a"),
            file("p-1.1.0-2.whl", "c", yanked=True),
        ]
        rel = pypi.parse_releases({"releases": {"1.1.0": files}})[0]
        simple = {f["filename"]: {"hashes": f["digests"]} for f in files}
        hashes = "--hash=sha256:[0-9a-f]{64}"
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp, "p-requirements.txt")
            pin.write_text(f"p==1.0.0 --hash=sha256:{'0' * 64}\n", encoding="utf-8")
            tool = {
                "file": str(pin),
                "version": {"regex": "^p==([0-9.]+) --hash="},
                "source": {"type": "pypi", "package": "p"},
                "fields": [
                    {
                        "path": {"regex": f"^p==[0-9.]+ ({hashes}(?: {hashes})*)$"},
                        "digest": {"everyFile": True},
                    }
                ],
            }
            with mock.patch.object(pypi, "simple_files", return_value=simple):
                edits, note = bump.planned_edits(tool, rel, Path(tmp), POLICY)
            pins.rewrite(edits)
            self.assertEqual(
                pin.read_text(encoding="utf-8"),
                f"p==1.1.0 --hash=sha256:{'a' * 64} --hash=sha256:{'b' * 64}\n",
            )
        self.assertIn("an install checks them again", note)

    def test_every_file_is_refused_where_the_registry_lists_no_hashes(self) -> None:
        rel = bump.Release("1.0.0", "1.0.0", NOW)
        tool = {"source": {"type": "npm", "package": "p"}}
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(bump.BumpError, "npm lists no hash"),
        ):
            bump.Verifier(tool, rel, Path(tmp), POLICY).digest(
                {"everyFile": True}, "1.0.0"
            )


if __name__ == "__main__":
    unittest.main()
