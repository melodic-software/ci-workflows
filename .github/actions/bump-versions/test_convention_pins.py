from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
CONVENTIONS = REPO / "docs" / "conventions" / "ecosystems"
VERSION = re.compile(r"(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)")


class ConventionPinsTest(unittest.TestCase):
    def test_no_ecosystem_record_names_a_version(self) -> None:
        records = sorted(CONVENTIONS.glob("*.yaml"))
        self.assertTrue(records)
        for file in records:
            for number, line in enumerate(
                file.read_text(encoding="utf-8").splitlines(), start=1
            ):
                where = f"{file.relative_to(REPO).as_posix()}:{number}"
                with self.subTest(line=where):
                    self.assertEqual(
                        VERSION.findall(line),
                        [],
                        f"{where} names a version that the action or manifest which "
                        "CI reads already holds. Fix: delete it, or name that file "
                        "instead. Not a fix: writing the same version here, or "
                        "changing this test.",
                    )


if __name__ == "__main__":
    unittest.main()
