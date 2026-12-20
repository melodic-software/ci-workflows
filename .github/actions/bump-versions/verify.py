"""Checksums, OCI digest lookups and release verification for bump-versions."""

from __future__ import annotations

import hashlib
import json
import re
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import policy as policy_mod
import runtime
import sources
from runtime import CURL_OPTIONS, HEX, BumpError, RunContext, file_digest
from sources.base import Release

OCI_ACCEPT = (
    "application/vnd.oci.image.index.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)


def parse_sums(text: str) -> dict[str, list[str]]:
    """`<hash>  <name>` lines (also `./name` and `*name`) to name -> hashes."""
    sums: dict[str, list[str]] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) != 2 or not re.fullmatch(r"[0-9a-fA-F]{32,128}", parts[0]):
            continue
        name = parts[1].lstrip("*").removeprefix("./")
        sums.setdefault(name, []).append(parts[0].lower())
    return sums


def lookup_sum(sums: dict[str, list[str]], name: str, algo: str) -> str:
    found = sums.get(name, [])
    if len(found) != 1 or len(found[0]) != HEX[algo]:
        raise BumpError(
            f"the checksums list '{name}' {len(found)} times, not exactly once as {algo}"
        )
    return found[0]


def apply_case(digest: str, case: str | None) -> str:
    return digest.upper() if case == "upper" else digest.lower()


def decoded_text(data: bytes) -> str:
    """UTF-8, or UTF-16 when a byte-order mark says so (PowerShell's hashes.sha256)."""
    return data.decode("utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8")


def zip_member_digest(archive: Path, member: str, algo: str) -> str:
    with zipfile.ZipFile(archive) as zf:
        try:
            data = zf.read(member)
        except KeyError:
            raise BumpError(f"{archive.name} has no member {member}") from None
    return hashlib.new(algo, data).hexdigest()


def oci_head(url: str, token: str | None = None) -> tuple[int, dict[str, str]]:
    """HEAD an OCI registry URL: status and lower-cased headers of the final response."""
    args = ["curl", "-sSI", *CURL_OPTIONS, "-H", f"Accept: {OCI_ACCEPT}"]
    if token:
        args += ["-H", f"Authorization: Bearer {token}"]
    blocks = runtime.run([*args, url]).strip().split("\r\n\r\n")
    lines = blocks[-1].splitlines()
    headers = {
        k.strip().lower(): v.strip()
        for k, v in (ln.split(":", 1) for ln in lines[1:] if ":" in ln)
    }
    return int(lines[0].split()[1]), headers


def bearer_url(challenge: str) -> str:
    """The token URL a registry's WWW-Authenticate Bearer challenge names."""
    params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
    query = {k: params[k] for k in ("service", "scope") if k in params}
    return f"{params['realm']}?{urlencode(query)}"


def oci_digest(image: str, tag: str) -> str | None:
    """Manifest digest of host/repo:tag, or None when the registry has no such tag."""
    host, _, repo = image.partition("/")
    url = f"https://{host}/v2/{repo}/manifests/{tag}"
    status, headers = oci_head(url)
    if status == 401:
        token = runtime.http_json(bearer_url(headers.get("www-authenticate", "")))[
            "token"
        ]
        status, headers = oci_head(url, token)
    if status == 404:
        return None
    digest = headers.get("docker-content-digest", "")
    if status != 200 or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise BumpError(f"{url} returned status {status} and no usable digest")
    return digest


class Verifier:
    def __init__(
        self,
        tool: dict[str, Any],
        release: Release,
        work: Path,
        policy: dict[str, Any],
        ctx: RunContext | None = None,
    ) -> None:
        self.tool, self.release, self.work, self.policy = tool, release, work, policy
        self.ctx = ctx or RunContext()
        self.verify = tool.get("verify", {})
        self.sums: dict[str, list[str]] | None = None
        self.cacert: Path | None = None
        self.notes: list[str] = []
        self.manifest: dict[str, Any] | None = None
        self.downloads: dict[str, Path] = {}
        self.assets: dict[str, Path] = {}
        self.crypto_verified: bool = False

    def download_asset(self, asset: str) -> Path:
        """Each asset fetched once per bump, so every check reads the same bytes."""
        if asset not in self.assets:
            repo = self.tool["source"]["repo"]
            runtime.run(
                [
                    "gh",
                    "release",
                    "download",
                    self.release.tag,
                    "-R",
                    repo,
                    "-p",
                    asset,
                    "-D",
                    str(self.work),
                    "--clobber",
                ]
            )
            self.assets[asset] = self.work / asset
        return self.assets[asset]

    def download(self, url: str) -> Path:
        """Each url fetched once per bump, so a zip and its member hash read the same bytes."""
        if url not in self.downloads:
            self.downloads[url] = runtime.fetch(
                url, self.work / f"download-{len(self.downloads)}"
            )
        return self.downloads[url]

    def checksums(self) -> dict[str, list[str]]:
        if self.sums is not None:
            return self.sums
        spec = self.verify.get("checksums")
        if not spec:
            raise BumpError("a digest names an asset but verify.checksums is not set")
        algo = str(spec.get("algo", "sha256"))
        if algo not in HEX:
            raise BumpError(f"verify.checksums algo {algo!r} is unsupported")
        path = self.download_asset(policy_mod.fill(spec["asset"], self.release.version))
        gpg = self.verify.get("signature", {}).get("gpg")
        if gpg:
            text = self.gpg_verified(path, gpg)
            self.notes.append(
                f"{path.name} signature checked against {gpg['fingerprint']}"
            )
        else:
            text = decoded_text(path.read_bytes())
            self.notes.append(f"sums from the release's {path.name}")
        parsed = parse_sums(text)
        expected_len = HEX[algo]
        if not any(
            len(digest) == expected_len
            for digests in parsed.values()
            for digest in digests
        ):
            raise BumpError(f"{path.name} contains no valid {algo} checksums")
        self.sums = parsed
        self.crypto_verified = True
        return self.sums

    def gpg_verified(self, signed: Path, gpg: dict[str, str]) -> str:
        keyring = self.work / "keyring.gpg"
        runtime.run(
            [
                "gpg",
                "--batch",
                "--yes",
                "--dearmor",
                "--output",
                str(keyring),
                str(self.policy["_dir"] / gpg["key"]),
            ]
        )
        plain = self.work / f"{signed.name}.txt"
        status = runtime.run(
            [
                "gpgv",
                "--keyring",
                str(keyring),
                "--status-fd",
                "1",
                "--output",
                str(plain),
                str(signed),
            ],
        )
        valid = [
            line.split()
            for line in status.splitlines()
            if line.startswith("[GNUPG:] VALIDSIG ")
        ]
        # VALIDSIG's last field is the primary key fingerprint:
        # https://github.com/gpg/gnupg/blob/master/doc/DETAILS#validsig-args
        if not valid or any(v[-1].upper() != gpg["fingerprint"].upper() for v in valid):
            raise BumpError(f"{signed.name} is not signed by {gpg['fingerprint']}")
        return plain.read_text(encoding="utf-8")

    def ca(self) -> Path | None:
        script = self.verify.get("caFromScript")
        if not script:
            return None
        if self.cacert is None:
            text = runtime.fetch(script, self.work / "ca-script").read_text(
                encoding="utf-8"
            )
            m = re.search(
                r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
                text,
                re.DOTALL,
            )
            if not m:
                raise BumpError(f"{script} embeds no certificate")
            self.cacert = self.work / "ca.pem"
            self.cacert.write_text(m.group(0) + "\n", encoding="utf-8")
            self.notes.append(f"digests fetched under the CA embedded in {script}")
        return self.cacert

    def _digest_url(
        self, spec: dict[str, Any], version: str, path: str, algo: str
    ) -> str:
        body = runtime.fetch(
            policy_mod.fill(spec["url"], version, path),
            self.work / "digest",
            self.ca(),
        )
        value = (body.read_text(encoding="utf-8").split() or [""])[0].lower()
        if not re.fullmatch(rf"[0-9a-f]{{{HEX[algo]}}}", value):
            raise BumpError(f"{spec['url']} served no {algo}")
        return value

    def _digest_download(
        self, spec: dict[str, Any], version: str, path: str, algo: str
    ) -> str:
        archive = self.download(policy_mod.fill(spec["download"], version, path))
        if "member" in spec:
            return zip_member_digest(
                archive, policy_mod.fill(spec["member"], version), algo
            )
        return file_digest(archive, algo)

    def _digest_oci(self, spec: dict[str, Any], version: str) -> str:
        found = oci_digest(
            spec["oci"], policy_mod.fill(spec.get("tag", "{version}"), version)
        )
        if not found:
            raise BumpError(f"{spec['oci']} has no tag for {version}")
        return found

    def _digest_manifest(self, spec: dict[str, Any]) -> str:
        value = self.manifest_value(spec["manifest"])
        if "pattern" not in spec or not re.fullmatch(spec["pattern"], value):
            raise BumpError(
                f"manifest value at {spec['manifest']} fails its required pattern"
            )
        return value

    def digest(self, spec: dict[str, Any], version: str, path: str = "") -> str:
        algo = spec.get("algo", "sha256")
        if "asset" in spec:
            value = lookup_sum(
                self.checksums(), policy_mod.fill(spec["asset"], version, path), algo
            )
        elif "url" in spec:
            value = self._digest_url(spec, version, path, algo)
        elif "download" in spec:
            value = self._digest_download(spec, version, path, algo)
        elif "assetFile" in spec:
            asset = self.download_asset(
                policy_mod.fill(spec["assetFile"], version, path)
            )
            value = file_digest(asset, algo)
        elif "oci" in spec:
            value = self._digest_oci(spec, version)
        elif "manifest" in spec:
            value = self._digest_manifest(spec)
        else:
            raise BumpError("a digest names no asset, url, download, oci or manifest")
        if "unverified" not in self.verify and any(
            k in spec for k in ("asset", "url", "oci", "manifest")
        ):
            self.crypto_verified = True
        return apply_case(value, spec.get("case"))

    def manifest_value(self, path: str) -> str:
        """One string from the release's JSON manifest, whose bytes the checksums cover."""
        if self.manifest is None:
            spec = self.verify.get("manifest")
            if not spec:
                raise BumpError(
                    "a field reads the manifest but verify.manifest is not set"
                )
            name = policy_mod.fill(spec["asset"], self.release.version)
            file = self.download_asset(name)
            if file_digest(file, "sha256") != lookup_sum(
                self.checksums(), name, "sha256"
            ):
                raise BumpError(f"{name} does not match the release checksums")
            self.manifest = json.loads(file.read_text(encoding="utf-8"))
        value: Any = self.manifest
        for key in path.strip(".").split("."):
            value = value.get(key) if isinstance(value, dict) else None
        if not isinstance(value, str) or not value:
            raise BumpError(f"the release manifest has no string at {path}")
        return value

    def publisher(self) -> None:
        """Run the checks not derived from the release's own download."""
        if "checksums" in self.verify:
            self.checksums()
        if "authenticode" in self.verify:
            self.authenticode(self.verify["authenticode"])
        if "attestation" in self.verify:
            self.attestation(self.verify["attestation"])

    def authenticode(self, spec: dict[str, str]) -> None:
        name = policy_mod.fill(spec["asset"], self.release.version)
        file = self.download_asset(name)
        der = runtime.fetch(spec["caUrl"], self.work / "ca.der")
        if file_digest(der, "sha256") != spec["caSha256"].lower():
            raise BumpError(f"{spec['caUrl']} is not the pinned root certificate")
        ca = self.work / "ca.pem"
        runtime.run(
            ["openssl", "x509", "-inform", "DER", "-in", str(der), "-out", str(ca)]
        )
        proc = runtime.run_raw(
            ["osslsigncode", "verify", "-CAfile", str(ca), "-in", str(file)]
        )
        out = proc.stdout
        signer = re.search(r"Signer #0:\s*\n\s*Subject: (.+)", out)
        if (
            proc.returncode != 0
            or "Signature verification: ok" not in out
            or "Number of verified signatures: 1" not in out
            or signer is None
            or signer.group(1).strip() != spec["subject"]
        ):
            raise BumpError(
                f"{name}: Authenticode check failed against {spec['subject']}"
            )
        if file_digest(file, "sha256") != lookup_sum(self.checksums(), name, "sha256"):
            raise BumpError(f"{name} does not match the release checksums")
        self.notes.append(f"Authenticode signer checked: {spec['subject']}")
        self.crypto_verified = True

    def attestation(self, spec: dict[str, Any]) -> None:
        common = [
            *["--repo", spec["repo"], "--signer-workflow", spec["signerWorkflow"]],
            *["--source-ref", f"refs/tags/{self.release.tag}"],
            "--deny-self-hosted-runners",
        ]
        if "sourceDigest" in spec:
            sha = self.manifest_value(spec["sourceDigest"])
            common += ["--signer-digest", sha, "--source-digest", sha]
        subjects = [
            str(self.download_asset(policy_mod.fill(a, self.release.version)))
            for a in spec.get("assets", [])
        ]
        oci = spec.get("oci")
        if oci:
            image = self.manifest_value(oci["image"])
            subjects.append(f"oci://{image}@{self.manifest_value(oci['digest'])}")
        for subject in subjects:
            runtime.run(["gh", "attestation", "verify", subject, *common])
        self.notes.append(
            f"{len(subjects)} subjects attested by {spec['signerWorkflow']}"
        )
        self.crypto_verified = True

    def registry(self) -> None:
        """Check and record the registry's own integrity data for the chosen version."""
        source = self.tool["source"]
        kind = sources.source_type(source)
        if kind.verify is not None:
            self.notes.append(kind.verify(self, source, self.release))
            self.crypto_verified = True

    def is_cryptographically_verified(self) -> bool:
        return self.crypto_verified and "unverified" not in self.verify

    def verification(self) -> str:
        if "note" in self.verify:
            self.notes.insert(0, self.verify["note"])
        if "unverified" in self.verify:
            self.notes.insert(0, f"unverified: {self.verify['unverified']}")
        return "; ".join(dict.fromkeys(self.notes)) or "none"
