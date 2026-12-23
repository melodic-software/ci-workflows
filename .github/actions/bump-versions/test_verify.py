from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import runtime
import verify
from test_bump import NOW, bump
from test_helpers import require_non_none as _require


class CertificateFilesTest(unittest.TestCase):
    def test_authenticode_keeps_the_ca_that_digests_are_fetched_under(self) -> None:
        def fake_fetch(_url: str, dest: Path, _cacert: Path | None = None) -> Path:
            dest.write_bytes(
                b"-----BEGIN CERTIFICATE-----script-----END CERTIFICATE-----"
            )
            return dest

        def fake_openssl(args: list[str]) -> None:
            Path(args[-1]).write_bytes(b"root")

        spec = {"asset": "a", "caUrl": "u", "caSha256": "0", "subject": "/CN=Example"}
        tool = {"source": {}, "verify": {"caFromScript": "https://s.example/i.sh"}}
        release = bump.Release("1.2.0", "v1.2.0", NOW)
        failed = mock.Mock(stdout="", returncode=1)
        with tempfile.TemporaryDirectory() as tmp:
            v = verify.Verifier(tool, release, Path(tmp), {"_dir": Path(tmp)})
            v.assets["a"] = Path(tmp) / "a"
            with (
                mock.patch.object(runtime, "fetch", side_effect=fake_fetch),
                mock.patch.object(runtime, "run", side_effect=fake_openssl),
                mock.patch.object(runtime, "run_raw", return_value=failed),
                mock.patch.object(verify, "file_digest", return_value="0"),
            ):
                cacert = v.ca()
                with self.assertRaises(bump.BumpError):
                    v.authenticode(spec)
                self.assertIn(b"script", _require(cacert).read_bytes())


if __name__ == "__main__":
    unittest.main()
