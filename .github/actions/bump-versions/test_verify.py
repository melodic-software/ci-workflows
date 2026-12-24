from __future__ import annotations

import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest import mock

import runtime
import sources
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


class SkipsReviewOnlyWhenSignedTest(unittest.TestCase):
    SUM = "a" * 64

    def verifier(self, tool: dict[str, Any]) -> verify.Verifier:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        work = Path(scratch.name)
        release = bump.Release("1.2.0", "v1.2.0", NOW)
        verifier = verify.Verifier(tool, release, work, {"_dir": work})
        verifier.assets["sums"] = work / "sums"
        verifier.assets["sums"].write_text(
            f"{self.SUM}  tool.tar.gz\n", encoding="utf-8"
        )
        return verifier

    def test_a_digest_from_the_release_host_proves_no_origin(self) -> None:
        digests = {
            "asset": {"asset": "tool.tar.gz"},
            "url": {"url": "https://releases.example/tool.sha256"},
            "oci": {"oci": "registry.example/o/tool"},
        }

        def fetch(_url: str, dest: Path, _cacert: Path | None = None) -> Path:
            dest.write_text(self.SUM, encoding="utf-8")
            return dest

        for label, digest in digests.items():
            with (
                self.subTest(label),
                mock.patch.object(runtime, "fetch", side_effect=fetch),
                mock.patch.object(
                    verify, "oci_digest", return_value=f"sha256:{self.SUM}"
                ),
            ):
                verifier = self.verifier({"verify": {"checksums": {"asset": "sums"}}})
                self.assertIn(self.SUM, verifier.digest(digest, "1.2.0"))
                self.assertFalse(verifier.is_cryptographically_verified())

    def test_a_signed_checksum_file_proves_origin(self) -> None:
        signed = {
            "checksums": {"asset": "sums"},
            "signature": {"gpg": {"fingerprint": "F", "key": "k"}},
        }
        verifier = self.verifier({"verify": signed})
        with mock.patch.object(
            verifier, "gpg_verified", return_value=f"{self.SUM}  tool.tar.gz\n"
        ):
            verifier.checksums()
        self.assertTrue(verifier.is_cryptographically_verified())

    def test_an_attestation_proves_origin(self) -> None:
        verifier = self.verifier({"source": {"repo": "o/r"}})
        spec = {"repo": "o/r", "signerWorkflow": "o/r/w.yml", "assets": ["sums"]}
        with mock.patch.object(runtime, "run", return_value=""):
            verifier.attestation(spec)
        self.assertTrue(verifier.is_cryptographically_verified())

    def test_only_registries_with_a_checked_signature_prove_origin(self) -> None:
        proving = set()
        for name, kind in sources.SOURCES.items():
            verifier = self.verifier({"source": {"type": name}})
            checked = replace(kind, verify=lambda *_: "checked")
            with mock.patch.object(sources, "source_type", return_value=checked):
                verifier.registry()
            if verifier.is_cryptographically_verified():
                proving.add(name)
        self.assertEqual(proving, {"npm", "nodejs-dist"})


if __name__ == "__main__":
    unittest.main()
