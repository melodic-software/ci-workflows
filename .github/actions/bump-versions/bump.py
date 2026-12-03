#!/usr/bin/env python3
"""Bump pinned tool versions under a repository's version-bump policy file.

prepare  resolves each tool's newest release past its cooldown, verifies it, and (unless
         --dry-run) rewrites the pins of each bump (one tool, or the tools sharing a group),
         runs the policy's afterBump hooks and saves the changed files per bump under --out,
         restoring the tree.
publish  commits each prepared bump through the API (so GitHub signs it) to
         version-bump/<bump>, opens or updates its pull request and arms auto-merge.
summary  writes the run's measurement table and fails when any tool failed or was deferred by
         a GitHub rate limit, so a throttled run never passes quietly.

Every run writes <out>/results.json: one row per tool with the current and latest version,
release date, days behind, the cooldown or exception applied, and the outcome, and one row
per bump with its tools, pull request and outcome.

Run from the root of the repository whose policy this is; every file named in the policy is
relative to that root, and key and CA files are relative to the policy file.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import zipfile
from collections.abc import Collection
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlencode

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import pins
import runtime
import sources
from pins import Pin, PinEdit
from runtime import (
    CURL_OPTIONS,
    HEX,
    BumpError,
    RateLimited,
    RunContext,
    failure_text,
    file_digest,
    parse_date,
    parse_version,
)
from sources.base import Release, SourceType

BRANCH_PREFIX = "version-bump/"
STANDARDS_DEPENDABOT_POLICY = "components/dependabot-policy/policy.json"
SOURCE_CONTROL = Path("docs/conventions/source-control.yaml")
DOWNLOAD_STANDARDS = Path(__file__).resolve().parent.parent / "download-standards"
COOLDOWN_CLASSES = ("own", "patch", "minor", "major")
SIGNER_EMAIL = "noreply@github.com"
TARGETS_MARKER = re.compile(r"<!-- version-bump-targets: (.*?) -->")
OCI_ACCEPT = (
    "application/vnd.oci.image.index.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)
SUMMARY_COLUMNS = (
    "Tool",
    "Current",
    "Latest",
    "Released",
    "Target",
    "Days behind",
    "Cooldown",
    "Exception",
    "Outcome",
)


def change_class(current: str, candidate: str) -> str:
    cur, new = parse_version(current), parse_version(candidate)
    if cur is None or new is None:
        raise BumpError(f"cannot classify {current} -> {candidate}")
    if cur[0] != new[0] or (cur[0] == 0 and cur[1:2] != new[1:2]):
        return "major"
    if cur[1:2] != new[1:2]:
        return "minor"
    return "patch"


def cooldown_days(
    policy: dict[str, Any], tool: dict[str, Any], current: str, candidate: str
) -> int:
    if "cooldownDays" in tool:
        return int(tool["cooldownDays"])
    days = policy["cooldownDays"]
    if tool["class"] == "own":
        return int(days["own"])
    return int(days[change_class(current, candidate)])


def in_line(
    current: tuple[int, ...], candidate: tuple[int, ...], line: str | None
) -> bool:
    """line major keeps the first number, minor the first two; None allows any release.

    Below 1.0 the minor number is the breaking one, so line major keeps it too.
    """
    width = {"major": 1, "minor": 2}.get(line or "", 0)
    if line == "major" and current[:1] == (0,):
        width = 2
    return candidate[:width] == current[:width]


@dataclass(frozen=True)
class Selection:
    latest: Release | None
    chosen: Release | None
    oldest_newer: Release | None
    cooldown: int
    beyond_line: Release | None = None


def select(
    releases: list[Release],
    current: str,
    policy: dict[str, Any],
    tool: dict[str, Any],
    now: dt.datetime,
) -> Selection:
    """Walk releases newer than the pin from newest down; take the first past its cooldown."""
    cur = parse_version(current)
    if cur is None:
        raise BumpError(f"pinned version {current!r} is not numeric")
    above = sorted(
        (r for r in releases if (parse_version(r.version) or ()) > cur),
        key=lambda r: parse_version(r.version) or (),
        reverse=True,
    )
    line = tool.get("line")
    newer = [r for r in above if in_line(cur, parse_version(r.version) or (), line)]
    beyond = next((r for r in above if r not in newer), None)
    if not newer:
        return Selection(None, None, None, 0, beyond)
    latest = newer[0]
    chosen = next(
        (
            r
            for r in newer
            if (now - r.date).total_seconds()
            >= cooldown_days(policy, tool, current, r.version) * 86400
        ),
        None,
    )
    oldest = min(newer, key=lambda r: r.date)
    return Selection(
        latest,
        chosen,
        oldest,
        cooldown_days(policy, tool, current, latest.version),
        beyond,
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


def fill(template: str, version: str, path: str = "") -> str:
    return template.replace("{version}", version).replace("{path}", path)


def pinned_version(tool: dict[str, Any], scalar: str) -> str:
    """The version inside a pin scalar written as tool.format (default the bare version)."""
    fmt = tool.get("format", "{version}")
    head, _, tail = fmt.partition("{version}")
    if not (scalar.startswith(head) and scalar.endswith(tail)) or len(scalar) <= len(
        head + tail
    ):
        raise BumpError(f"pin {scalar!r} does not match the format {fmt!r}")
    return scalar[len(head) : len(scalar) - len(tail)]


def apply_case(digest: str, case: str | None) -> str:
    return digest.upper() if case == "upper" else digest.lower()


def days_between(earlier: dt.datetime | None, now: dt.datetime) -> int:
    return 0 if earlier is None else max(0, (now - earlier).days)


def group_units(tools: dict[str, dict[str, Any]]) -> dict[str, list[str]]:
    """Bump name -> its tools: a tool's group, else the tool alone.

    Tools that move the same golden rows or adjacent lines of one file share a group, so
    their patch and minor bumps land in one pull request instead of conflicting with each
    other. A major splits into its own pull request (prepare_bump); when both are open, the
    one merged second conflicts until the next run rebuilds it.
    """
    units: dict[str, list[str]] = {}
    for name, tool in tools.items():
        units.setdefault(tool.get("group", name), []).append(name)
    return units


def targets_marker(rows: list[dict[str, Any]]) -> str:
    return ",".join(f"{r['tool']}={r['target']}" for r in rows)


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
        token = runtime.http_json(bearer_url(headers.get("www-authenticate", "")))["token"]
        status, headers = oci_head(url, token)
    if status == 404:
        return None
    digest = headers.get("docker-content-digest", "")
    if status != 200 or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise BumpError(f"{url} returned status {status} and no usable digest")
    return digest


def decoded_text(data: bytes) -> str:
    """UTF-8, or UTF-16 when a byte-order mark says so (PowerShell's hashes.sha256)."""
    return data.decode("utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8")


def source_type(source: dict[str, Any]) -> SourceType:
    return sources.source_type(source)


def list_releases(
    source: dict[str, Any],
    policy: dict[str, Any],
    now: dt.datetime,
    ctx: RunContext | None = None,
) -> list[Release]:
    return source_type(source).list(source, policy, now, ctx or RunContext())


def date_tags(
    source: dict[str, Any],
    releases: list[Release],
    current: str,
    ctx: RunContext | None = None,
) -> list[Release]:
    """Read per-release dates for sources whose index omits the release's own date, only for
    versions above the pin (github-tag and go-dev tag commit date, goproxy `.info` Time,
    dotnet-channel GA date, winget-pkgs version folder's first commit)."""
    kind = source_type(source)
    if kind.date is None:
        return releases
    run_ctx = ctx or RunContext()
    cur = parse_version(current) or ()
    return [
        kind.date(source, r, run_ctx) if (parse_version(r.version) or ()) > cur else r
        for r in releases
    ]


def with_image(
    source: dict[str, Any], releases: list[Release], current: str
) -> list[Release]:
    """Drop releases above the pin whose version has no tag in source.requireImage."""
    image = source.get("requireImage")
    if not image:
        return releases
    cur = parse_version(current) or ()
    return [
        r
        for r in releases
        if (parse_version(r.version) or ()) <= cur or oci_digest(image, r.version)
    ]


def release_url(source: dict[str, Any], release: Release) -> str:
    return source_type(source).url(source, release)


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
        path = self.download_asset(fill(spec["asset"], self.release.version))
        gpg = self.verify.get("signature", {}).get("gpg")
        if gpg:
            text = self.gpg_verified(path, gpg)
            self.notes.append(
                f"{path.name} signature checked against {gpg['fingerprint']}"
            )
        else:
            text = decoded_text(path.read_bytes())
            self.notes.append(f"sums from the release's {path.name}")
        self.sums = parse_sums(text)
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
            text = runtime.fetch(script, self.work / "ca-script").read_text(encoding="utf-8")
            m = re.search(
                r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", text, re.DOTALL
            )
            if not m:
                raise BumpError(f"{script} embeds no certificate")
            self.cacert = self.work / "ca.pem"
            self.cacert.write_text(m.group(0) + "\n", encoding="utf-8")
            self.notes.append(f"digests fetched under the CA embedded in {script}")
        return self.cacert

    def digest(self, spec: dict[str, Any], version: str, path: str = "") -> str:
        algo = spec.get("algo", "sha256")
        if "asset" in spec:
            value = lookup_sum(
                self.checksums(), fill(spec["asset"], version, path), algo
            )
        elif "url" in spec:
            body = runtime.fetch(
                fill(spec["url"], version, path), self.work / "digest", self.ca()
            )
            value = (body.read_text(encoding="utf-8").split() or [""])[0].lower()
            if not re.fullmatch(rf"[0-9a-f]{{{HEX[algo]}}}", value):
                raise BumpError(f"{spec['url']} served no {algo}")
        elif "download" in spec:
            archive = self.download(fill(spec["download"], version, path))
            if "member" in spec:
                value = zip_member_digest(archive, fill(spec["member"], version), algo)
            else:
                value = file_digest(archive, algo)
        elif "assetFile" in spec:
            asset = self.download_asset(fill(spec["assetFile"], version, path))
            value = file_digest(asset, algo)
        elif "oci" in spec:
            found = oci_digest(spec["oci"], fill(spec.get("tag", "{version}"), version))
            if not found:
                raise BumpError(f"{spec['oci']} has no tag for {version}")
            value = found
        elif "manifest" in spec:
            value = self.manifest_value(spec["manifest"])
            if "pattern" not in spec or not re.fullmatch(spec["pattern"], value):
                raise BumpError(
                    f"manifest value at {spec['manifest']} fails its required pattern"
                )
        else:
            raise BumpError("a digest names no asset, url, download, oci or manifest")
        return apply_case(value, spec.get("case"))

    def manifest_value(self, path: str) -> str:
        """One string from the release's JSON manifest, whose bytes the checksums cover."""
        if self.manifest is None:
            spec = self.verify.get("manifest")
            if not spec:
                raise BumpError(
                    "a field reads the manifest but verify.manifest is not set"
                )
            name = fill(spec["asset"], self.release.version)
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
        if "authenticode" in self.verify:
            self.authenticode(self.verify["authenticode"])
        if "attestation" in self.verify:
            self.attestation(self.verify["attestation"])

    def authenticode(self, spec: dict[str, str]) -> None:
        name = fill(spec["asset"], self.release.version)
        file = self.download_asset(name)
        der = runtime.fetch(spec["caUrl"], self.work / "ca.der")
        if file_digest(der, "sha256") != spec["caSha256"].lower():
            raise BumpError(f"{spec['caUrl']} is not the pinned root certificate")
        ca = self.work / "ca.pem"
        runtime.run(["openssl", "x509", "-inform", "DER", "-in", str(der), "-out", str(ca)])
        proc = runtime.run_raw(["osslsigncode", "verify", "-CAfile", str(ca), "-in", str(file)])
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
            str(self.download_asset(fill(a, self.release.version)))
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

    def registry(self) -> None:
        """Check and record the registry's own integrity data for the chosen version."""
        source = self.tool["source"]
        kind = source_type(source)
        if kind.verify is not None:
            self.notes.append(kind.verify(self, source, self.release))

    def verification(self) -> str:
        if "note" in self.verify:
            self.notes.insert(0, self.verify["note"])
        if "unverified" in self.verify:
            self.notes.insert(0, f"unverified: {self.verify['unverified']}")
        return "; ".join(dict.fromkeys(self.notes)) or "none"


def zip_member_digest(archive: Path, member: str, algo: str) -> str:
    with zipfile.ZipFile(archive) as zf:
        try:
            data = zf.read(member)
        except KeyError:
            raise BumpError(f"{archive.name} has no member {member}") from None
    return hashlib.new(algo, data).hexdigest()


def planned_edits(
    tool: dict[str, Any],
    release: Release,
    work: Path,
    policy: dict[str, Any],
    ctx: RunContext | None = None,
) -> tuple[list[PinEdit], str]:
    """Planned PinEdits for every scalar the bump rewrites, and the verification note."""
    file = Path(tool["file"])
    version = release.version
    verifier = Verifier(tool, release, work, policy, ctx=ctx)
    verifier.registry()
    targets: list[tuple[Pin, str]] = [
        (
            pins.pin_for(
                tool["version"], tool["file"], by_path=bool(tool.get("eachRecord"))
            ),
            fill(tool.get("format", "{version}"), version),
        )
    ]
    for item in tool.get("fields", []):
        new = (
            fill(item["template"], version)
            if "template" in item
            else verifier.digest(item["digest"], version)
        )
        targets.append((pins.pin_for(item["path"], item.get("file", tool["file"])), new))
    listing = tool.get("fileList")
    if listing:
        targets += file_list_edits(tool, listing, release, verifier, file)
    verifier.publisher()
    edits = [pin.plan(new) for pin, new in targets]
    if tool.get("reportUnpinned"):
        pinned = {
            fill(f["digest"]["asset"], version)
            for f in tool["fields"]
            if "asset" in f.get("digest", {})
        }
        extra = sorted(set(verifier.checksums()) - pinned)
        verifier.notes.append(
            f"release assets not pinned: {', '.join(extra) or 'none'}"
        )
    return edits, verifier.verification()


def file_list_edits(
    tool: dict[str, Any],
    listing: dict[str, str],
    release: Release,
    verifier: Verifier,
    file: Path,
) -> list[tuple[Pin, str]]:
    entries = runtime.yq_json(listing["path"], file)
    tree = runtime.gh_json(
        f"repos/{tool['source']['repo']}/git/trees/{release.tag}?recursive=1",
        ctx=verifier.ctx,
    )
    match = re.compile(listing["treeMatch"])
    upstream = {
        t["path"]
        for t in tree["tree"]
        if t["type"] == "blob" and match.search(t["path"])
    }
    listed = {e["path"] for e in entries if match.search(e["path"])}
    if upstream != listed:
        added, gone = sorted(upstream - listed), sorted(listed - upstream)
        raise BumpError(
            f"{release.tag} changes the file list (added {added}, removed {gone}); edit it by hand"
        )
    targets: list[tuple[Pin, str]] = []
    for i, entry in enumerate(entries):
        url = fill(listing["url"], release.version, entry["path"])
        targets.append((pins.pin_for(f"{listing['path']}[{i}].url", tool["file"]), url))
        sha = file_digest(runtime.fetch(url, verifier.work / "file"), "sha256")
        targets.append((pins.pin_for(f"{listing['path']}[{i}].sha256", tool["file"]), sha))
    return targets


def run_hooks(
    policy: dict[str, Any], ready: list[tuple[dict[str, Any], dict[str, Any], Any]]
) -> None:
    """Run the policy's afterBump commands; each reads the bump from VERSION_BUMP_READY."""
    payload = [
        {"name": row["tool"], "version": row["target"], "tool": tool}
        for row, tool, _ in ready
    ]
    env = {"VERSION_BUMP_READY": json.dumps(payload)}
    for argv in policy.get("afterBump", []):
        runtime.run(argv, env=env)


def changed_paths() -> list[str]:
    """Tracked files the bump rewrote; a bump never adds a file."""
    return runtime.run(["git", "diff", "--name-only"]).split()


def standards_checkout() -> Path:
    """This job's checkout of melodic-software/standards at STANDARDS_REF (download-standards)."""
    return Path(runtime.run(["bash", str(DOWNLOAD_STANDARDS / "checkout.sh")]).strip())


def standards_cooldown_days(policy_path: Path) -> dict[str, int]:
    """cooldownDays from the standards dependabot-policy, read only from the standards
    repository the repository's source-control.yaml names (download-standards/named.sh)."""
    try:
        source_control = SOURCE_CONTROL.read_text(encoding="utf-8")
    except FileNotFoundError:
        source_control = ""
    named = runtime.run_raw(
        ["bash", str(DOWNLOAD_STANDARDS / "named.sh")], input_text=source_control
    )
    if named.returncode != 0:
        raise SystemExit(
            f"{policy_path} sets no cooldownDays and {named.stderr.strip()}, so no dependabot"
            " policy is read"
        )
    try:
        path = standards_checkout() / STANDARDS_DEPENDABOT_POLICY
    except BumpError as exc:
        raise SystemExit(f"the standards dependabot policy could not be read: {exc}") from None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit(
            f"{policy_path} sets no cooldownDays and the standards {path} is absent"
        ) from None
    except json.JSONDecodeError as exc:
        raise SystemExit(f"{path} is not valid JSON: {exc}") from None
    days = doc.get("cooldownDays") if isinstance(doc, dict) else None
    if not isinstance(days, dict) or not all(
        type(days.get(c)) is int and days[c] >= 0 for c in COOLDOWN_CLASSES
    ):
        raise SystemExit(
            f"{path} cooldownDays must give a non-negative integer for each of"
            f" {', '.join(COOLDOWN_CLASSES)}"
        )
    return {c: days[c] for c in COOLDOWN_CLASSES}


def load_policy(path: Path) -> dict[str, Any]:
    """The version-bump policy; its own cooldownDays wins over the standards org policy's."""
    policy: dict[str, Any] = runtime.yq_json(".", path)
    policy["_dir"] = path.resolve().parent
    if "cooldownDays" not in policy:
        policy["cooldownDays"] = standards_cooldown_days(path)
    if "tools" in policy:
        policy["tools"] = expand_each(policy["tools"])
        check_branches(policy["tools"])
    return policy


def check_branches(tools: dict[str, dict[str, Any]]) -> None:
    """Fail when two units would share a branch: a bump of either would overwrite the other.

    Every group and every tool (which a major or changed-manifest move splits out onto its
    own branch) gets a branch; branch_name folds `/` and illegal ref characters, so two
    different names can land on one.
    """
    owners: dict[str, str] = {}
    for name in sorted({*group_units(tools), *tools}):
        branch = branch_name(name)
        if owners.setdefault(branch, name) != name:
            raise SystemExit(f"{owners[branch]} and {name} would both bump on {branch}; rename one")


def expand_each(tools: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Each `each:` entry as one tool per record of its list, named <entry>/<record key>.

    `where` keeps the records whose fields equal every value it names; a record's pin is
    `<each>[<index>].<version>` in the entry's file, edited by that path when the file is
    JSON (eachRecord), since records can share a version string. Records are third-party
    unless the entry sets a class.
    """
    out: dict[str, dict[str, Any]] = {}
    for name, entry in tools.items():
        if "each" not in entry:
            out[name] = entry
            continue
        listed: Any = runtime.yq_json(entry["each"], Path(entry["file"]))
        if not isinstance(listed, list):
            raise SystemExit(f"{name}: {entry['each']} in {entry['file']} is not a list")
        records = cast("list[dict[str, Any]]", listed)
        where: dict[str, Any] = entry.get("where", {})
        base = {k: v for k, v in entry.items() if k not in {"each", "where", "key"}}
        for i, record in enumerate(records):
            if any(record.get(k) != v for k, v in where.items()):
                continue
            tool = f"{name}/{record[entry['key']]}"
            if tool in out:
                raise SystemExit(f"{name}: {entry['file']} lists {tool} twice")
            pin = record.get(entry["version"])
            if pin is not None and not isinstance(pin, str):
                records_file = entry["file"]
                raise SystemExit(
                    f"{name}: {tool} {entry['version']} is {pin!r}, not a string; quote it"
                    f" in {records_file} (YAML reads 26.04 as a number)"
                )
            out[tool] = {
                "class": "third-party",
                **base,
                "version": f"{entry['each']}[{i}].{entry['version']}",
                "source": {**entry["source"], "package": record[entry["key"]]},
                "eachRecord": True,
            }
    return out


def selected_tools(policy: dict[str, Any], only: str) -> dict[str, dict[str, Any]]:
    """The tools named (a group name selects all of its tools), else every tool."""
    tools = policy["tools"]
    if not only.strip():
        return tools
    names = [n.strip() for n in only.split(",") if n.strip()]
    groups = group_units(tools)
    unknown = [n for n in names if n not in tools and n not in groups]
    if unknown:
        raise SystemExit(f"unknown tools: {', '.join(unknown)}")
    wanted = {t for n in names for t in groups.get(n, [n])}
    return {n: t for n, t in tools.items() if n in wanted}


def iso(d: dt.datetime | None) -> str | None:
    return None if d is None or d.year == dt.MAXYEAR else d.isoformat()


def resolve_tool(
    row: dict[str, Any],
    tool: dict[str, Any],
    policy: dict[str, Any],
    now: dt.datetime,
    work: Path,
    ctx: RunContext | None = None,
) -> list[PinEdit] | None:
    """Fill row in place, so a failure part way keeps what was measured; the edits, if any."""
    run_ctx = ctx or RunContext()
    scalar = pins.read_pin(tool["version"], Path(tool["file"]))
    row["current"] = pinned_version(tool, str(scalar))
    releases = with_image(
        tool["source"],
        date_tags(
            tool["source"],
            list_releases(tool["source"], policy, now, ctx=run_ctx),
            row["current"],
            ctx=run_ctx,
        ),
        row["current"],
    )
    sel = select(releases, row["current"], policy, tool, now)
    if sel.beyond_line:
        row["latestOutsideLine"] = sel.beyond_line.version
    row |= {
        "latest": sel.latest.version if sel.latest else row["current"],
        "latestDate": iso(sel.latest.date) if sel.latest else None,
        "daysBehind": days_between(
            sel.oldest_newer.date if sel.oldest_newer else None, now
        ),
        "cooldownDays": sel.cooldown,
        "cooldownApplied": bool(sel.latest and sel.chosen != sel.latest),
        "exception": None,
        "target": sel.chosen.version if sel.chosen else None,
    }
    if sel.chosen is None:
        row["outcome"] = "current" if sel.latest is None else "held-by-cooldown"
        return None
    row["sourceType"] = tool["source"]["type"]
    row["targetCooldown"] = cooldown_days(
        policy, tool, row["current"], sel.chosen.version
    )
    work.mkdir(parents=True, exist_ok=True)
    edits, verification = planned_edits(tool, sel.chosen, work, policy, ctx=run_ctx)
    row["verification"] = verification
    row["edits"] = [e.to_result() for e in edits]
    row["releaseUrl"] = release_url(tool["source"], sel.chosen)
    changes = source_type(tool["source"]).changes
    if changes is not None:
        found = changes(tool["source"], row["current"], sel.chosen, run_ctx)
        if found:
            row["manifestChanges"] = found
    row["outcome"] = "resolved"
    return edits


Ready = tuple[dict[str, Any], dict[str, Any], list[PinEdit]]


def apply_bump(
    bump: dict[str, Any],
    ready: list[Ready],
    out: Path,
    policy: dict[str, Any],
) -> None:
    """Rewrite every ready pin of one bump, run the hooks and capture the changed files."""
    try:
        for _, _, edits in ready:
            pins.rewrite(edits)
        run_hooks(policy, ready)
        paths = changed_paths()
        dest = out / "bumps" / bump["name"] / "files"
        dest.mkdir(parents=True, exist_ok=True)
        for i, p in enumerate(paths):
            shutil.copyfile(p, dest / str(i))
        bump["paths"] = paths
    finally:
        tracked = runtime.run(["git", "diff", "--name-only"]).split()
        if tracked:
            runtime.run(["git", "restore", "--source=HEAD", "--", *tracked])


def branch_name(name: str) -> str:
    """version-bump/<name>, with an each: record's <entry>/<id> as <entry>--<id>.

    A branch cannot sit inside another branch's name, so version-bump/<entry>/<id> could not
    exist beside the version-bump/<entry> group branch. The rest keeps a git ref legal.
    """
    safe = re.sub(r"[^A-Za-z0-9._+-]+", "-", name.replace("/", "--"))
    safe = re.sub(r"\.{2,}", ".", safe).strip(".").removesuffix(".lock")
    return f"{BRANCH_PREFIX}{safe}"


def new_bump(name: str, names: list[str]) -> dict[str, Any]:
    return {"name": name, "branch": branch_name(name), "tools": names}


def finish_bump(
    bump: dict[str, Any], ready: list[Ready], out: Path, policy: dict[str, Any], dry_run: bool
) -> None:
    """Write one bump's ready pins and record its outcome on the bump and its rows."""
    bump["targets"] = targets_marker([r for r, _, _ in ready])
    if dry_run:
        bump["outcome"] = "dry-run"
    else:
        try:
            apply_bump(bump, ready, out, policy)
            bump["outcome"] = "prepared"
        except Exception as exc:  # noqa: BLE001  # recorded as this bump's failure
            bump["outcome"], bump["detail"] = "failed", failure_text(exc)
    for row, _, _ in ready:
        row["bump"] = bump["name"]
        row["outcome"] = bump["outcome"]
        if bump.get("detail"):
            row["detail"] = bump["detail"]


def stale_bump(bump: dict[str, Any], dry_run: bool) -> bool:
    """Mark bump stale when the bot still holds an open pull request on its branch."""
    stale = bot_prs(bump["branch"])
    if not stale:
        return False
    bump["targets"] = targets_marker([])
    bump["stalePr"] = stale[0]["number"]
    bump["outcome"] = "dry-run" if dry_run else "stale-pr"
    return True


def is_major(row: dict[str, Any]) -> bool:
    return change_class(row["current"], row["target"]) == "major"


def prepare_bump(
    unit: str,
    names: list[str],
    tools: dict[str, dict[str, Any]],
    policy: dict[str, Any],
    now: dt.datetime,
    out: Path,
    dry_run: bool,
    taken: Collection[str] = (),
    ctx: RunContext | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """One unit's bumps and rows.

    In a group, a tool whose move is major by its cooldown class, or whose installer manifest
    changed, gets its own bump on version-bump/<tool>, so the group's other moves keep
    auto-merge and the split one can be reviewed and reverted alone. A tool whose name is
    another unit's keeps its place in the group rather than share that unit's branch.
    """
    run_ctx = ctx or RunContext()
    grouped = len(names) > 1
    rows: list[dict[str, Any]] = []
    ready: list[Ready] = []
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        for name in names:
            tool = tools[name]
            row: dict[str, Any] = {
                "tool": name,
                "bump": unit,
                "class": tool.get("class"),
                "file": tool.get("file"),
            }
            try:
                edits = resolve_tool(row, tool, policy, now, Path(tmp) / name, ctx=run_ctx)
                if edits is not None:
                    ready.append((row, tool, edits))
            except RateLimited as exc:
                row["outcome"], row["detail"] = "deferred", str(exc)
            except Exception as exc:  # noqa: BLE001  # one tool's bad data must not end the run
                row["outcome"], row["detail"] = "failed", failure_text(exc)
            rows.append(row)
            print(json.dumps({k: v for k, v in row.items() if k != "edits"}), flush=True)
            for edit in row.get("edits", []):
                print(f"  {edit['path']}: {edit['old']} -> {edit['new']}")
        split = [
            i
            for i in ready
            if grouped
            and i[0]["tool"] not in taken
            and (is_major(i[0]) or i[0].get("manifestChanges"))
        ]
        rest = [i for i in ready if i not in split]
        bumps: list[dict[str, Any]] = []
        for item in split:
            own = new_bump(item[0]["tool"], [item[0]["tool"]])
            own["split"] = "changed-manifest" if item[0].get("manifestChanges") else "major"
            finish_bump(own, [item], out, policy, dry_run)
            bumps.append(own)
        group = new_bump(unit, names)
        if rest:
            finish_bump(group, rest, out, policy, dry_run)
        elif all(
            r["outcome"] in {"current", "held-by-cooldown"}
            for r in rows
            if all(r is not i[0] for i in split)
        ):
            stale_bump(group, dry_run)
        group.setdefault("targets", targets_marker([]))
        group.setdefault("outcome", "none")
        bumps.insert(0, group)
        if grouped:
            split_tools = {i[0]["tool"] for i in split}
            for row in rows:
                name = row["tool"]
                if (
                    name in split_tools
                    or name in taken
                    or row.get("outcome") in {"failed", "deferred"}
                ):
                    continue
                own = new_bump(name, [name])
                if stale_bump(own, dry_run):
                    bumps.append(own)
    return bumps, rows


def cmd_prepare(args: argparse.Namespace) -> int:
    if not args.dry_run and changed_paths():
        raise SystemExit("prepare needs a clean tree; commit or stash first")
    policy = load_policy(Path(args.policy))
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    now = parse_date(args.now) if args.now else dt.datetime.now(dt.UTC)
    tools = selected_tools(policy, args.only)
    ctx = RunContext()
    rows: list[dict[str, Any]] = []
    bumps: list[dict[str, Any]] = []
    taken = set(group_units(policy["tools"]))
    for unit, names in group_units(tools).items():
        unit_bumps, unit_rows = prepare_bump(
            unit, names, tools, policy, now, out, args.dry_run, taken, ctx=ctx
        )
        bumps += unit_bumps
        rows += unit_rows
    rows.extend(
        {"tool": exc["tool"], "exception": exc["reason"], "outcome": "exception"}
        for exc in policy.get("exceptions", [])
    )
    results = {
        "generatedAt": now.isoformat(),
        "repository": os.environ.get("GITHUB_REPOSITORY"),
        "policy": args.policy,
        "prNotes": policy.get("prNotes", []),
        "tools": rows,
        "bumps": bumps,
        "githubApiCalls": dict(ctx.api_calls),
    }
    print(json.dumps({"event": "github-api-calls", **ctx.api_calls}), flush=True)
    write_results(out, results)
    return 0


def write_results(out: Path, results: dict[str, Any]) -> None:
    (out / "results.json").write_text(
        json.dumps(results, indent=2) + "\n", encoding="utf-8"
    )


def pr_title(bump: dict[str, Any], rows: list[dict[str, Any]]) -> str:
    if len(rows) == 1:
        return f"chore(deps): bump {rows[0]['tool']} to {rows[0]['target']}"
    return f"chore(deps): bump {len(rows)} {bump['name']} pins"


def manifest_table(rows: list[dict[str, Any]]) -> str:
    """The installer facts each row's bump changes, as a table, or nothing."""
    cells = [
        (r["tool"], c["field"], c["old"], c["new"])
        for r in rows
        for c in r.get("manifestChanges", [])
    ]
    if not cells:
        return ""
    lines = [
        "",
        "",
        "The installer manifest changed, so this bump waits for review:",
        "",
        "| Tool | Field | Old | New |",
        "|---|---|---|---|",
        *("| " + " | ".join(v.replace("|", "\\|") for v in cell) + " |" for cell in cells),
    ]
    return "\n".join(lines)


def pr_body(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    workflow_url: str,
    policy_path: str,
    notes: list[str],
) -> str:
    summary = "\n".join(
        f"- {r['tool']} {r['current']} -> {r['target']} ([release]({r['releaseUrl']})),"
        f" a {r['class']} release past its {r['targetCooldown']}-day cooldown"
        for r in rows
    ) + manifest_table(rows)
    changes = "\n".join(
        f"- `{e['path']}`: `{e['old']}` -> `{e['new']}`"
        for r in rows
        for e in r["edits"]
    )
    verification = "\n".join(f"- {r['tool']}: {r['verification']}" for r in rows)
    files = "\n".join(f"- `{p}`" for p in bump["paths"])
    note_lines = "".join(f"- {n}\n" for n in notes)
    return f"""No related issue: scheduled pin bump under `{policy_path}`.

## Summary

{summary}

## Fix

{changes}

Files:
{files}

## Verification

{verification}
{note_lines}
## Related

- Opened by {workflow_url}

<!-- version-bump-targets: {bump["targets"]} -->
"""


def bot_prs(branch: str, repo: str | None = None) -> list[dict[str, Any]]:
    """Open same-repository pull requests from branch authored by a bot account.

    `gh pr list --head` matches the branch name only, so a fork's branch of the same
    name is filtered out here.
    """
    fields = "number,title,body,mergeable,isCrossRepository,author"
    args = ["gh", "pr", "list", "--head", branch, "--state", "open", "--json", fields]
    if repo:
        args += ["-R", repo]
    prs: list[dict[str, Any]] = json.loads(runtime.run(args))
    return [p for p in prs if not p["isCrossRepository"] and p["author"].get("is_bot")]


MERGEABLE_TRIES = 5
MERGEABLE_WAIT = 3.0


def own_prs(branch: str, repo: str, app_slug: str) -> list[dict[str, Any]]:
    """The bot's own pull requests from branch: gh names an App author app/<slug>.

    GitHub computes `mergeable` in the background and reports UNKNOWN until it has, as it
    does right after another merge moves the base; a conflicting pull request read then
    would be left as it is. So an UNKNOWN pull request is read again, a few seconds apart.
    """
    logins = {f"app/{app_slug}", f"{app_slug}[bot]"}
    for _ in range(MERGEABLE_TRIES - 1):
        prs = [p for p in bot_prs(branch, repo) if p["author"]["login"] in logins]
        if not prs or prs[0].get("mergeable") != "UNKNOWN":
            return prs
        time.sleep(MERGEABLE_WAIT)
    return [p for p in bot_prs(branch, repo) if p["author"]["login"] in logins]


def tag_cooldown(rows: list[dict[str, Any]]) -> int:
    """Longest cooldown among a bump's author-dated rows, run again from the bot's commit."""
    author_dated = sources.author_dated()
    return max(
        (int(r["targetCooldown"]) for r in rows if r.get("sourceType") in author_dated),
        default=0,
    )


REVIEW_LANES = ("claude-review", "claude-security-review")
LANE_AUTHOR = "github-actions[bot]"
REVIEW_STALL_DAYS = 3


def unreviewed_lanes(
    pr: int, repo: str, sha: str, ctx: RunContext | None = None
) -> list[str]:
    """The AI review lanes without a clean, complete verdict on ``sha`` of the pull request.

    A lane counts only through a comment by LANE_AUTHOR that opens with pr-review-cli's
    ``<!-- claude-lane-reviewed-head lane=<lane> sha=<sha> -->`` marker and whose status line
    reads ``**<lane>** reviewed `<sha>`: ...; 0 finding(s), ...``. That excludes a marker
    anyone else wrote or quoted, a partial review, and findings the lane could only put in
    its summary; a lane that could not run (a usage limit, a skip) posts none.
    """
    if ctx is not None:
        ctx.api_calls["rest"] += 1
    lines = runtime.run(
        [
            *["gh", "api", "--paginate", f"repos/{repo}/issues/{pr}/comments"],
            *["--jq", f'.[] | select(.user.login == "{LANE_AUTHOR}") | .body | @json'],
        ]
    )
    bodies = [json.loads(line) for line in lines.splitlines() if line]

    def clean(lane: str, body: str) -> bool:
        head, _, rest = body.partition("\n")
        status = re.compile(
            rf"^\*\*{re.escape(lane)}\*\* reviewed `{sha}`: [^\n]*; 0 finding\(s\), ",
            re.MULTILINE,
        )
        marker = f"<!-- claude-lane-reviewed-head lane={lane} sha={sha} -->"
        return head == marker and bool(status.search(rest))

    return [lane for lane in REVIEW_LANES if not any(clean(lane, b) for b in bodies)]


def disarm_auto_merge(pr: int, repo: str) -> None:
    """Drop any auto-merge arm a rebuilt pull request still carries from an earlier target.

    gh fails where no arm exists; that failure is accepted only once the pull request reads
    back with no arm, so any other failure leaves the run red instead of the old arm live.
    """
    proc = runtime.run_raw(["gh", "pr", "merge", str(pr), "-R", repo, "--disable-auto"])
    if proc.returncode == 0:
        return
    armed = runtime.run(
        [
            *["gh", "pr", "view", str(pr), "-R", repo],
            *["--json", "autoMergeRequest", "--jq", ".autoMergeRequest != null"],
        ]
    ).strip()
    if armed != "false":
        raise BumpError(
            f"could not disable auto-merge on #{pr}: {proc.stderr.strip()[-400:]}"
        )


def arm_auto_merge(
    bump: dict[str, Any], rows: list[dict[str, Any]], repo: str, tip: dict[str, Any]
) -> None:
    """Arm auto-merge, except while a tag source in the bump is still inside its cooldown.

    A tag's commit date (and the module proxy's .info Time for a git-sourced module) is set
    by whoever made the commit, so for those sources the cooldown also runs from the bot's
    own commit, whose date GitHub sets. A bump is armed only once both AI review lanes have
    posted a complete verdict with no finding on the branch tip (unreviewed_lanes): the
    required checks do not wait for the lanes, so a later run arms it once both have; a tip
    still unreviewed after REVIEW_STALL_DAYS fails the bump, so the run's failure alert says
    the lanes are stalled (a usage limit, a broken lane) instead of updates stopping quietly. A bump
    whose installer manifest changed (winget-pkgs) is never armed: the new install differs
    from the one the lock was adopted with.
    """
    missing = unreviewed_lanes(bump["pr"], repo, tip["sha"])
    held = (
        f"waits for {' and '.join(missing)} on {tip['sha'][:12]}"
        if missing
        else "the installer manifest changed; waits for review"
        if any(r.get("manifestChanges") for r in rows)
        else None
    )
    if held:
        disarm_auto_merge(bump["pr"], repo)
        bump["autoMerge"] = False
        bump["detail"] = held
        age = dt.datetime.now(dt.UTC) - parse_date(tip["date"])
        if missing and age >= dt.timedelta(days=REVIEW_STALL_DAYS):
            raise BumpError(
                f"{held} for {age.days} days; check the AI review lanes (usage limit or failure)"
            )
        return
    wait = int(bump.get("tagCooldown", 0))
    if wait:
        age = dt.datetime.now(dt.UTC) - parse_date(tip["date"])
        if age.total_seconds() < wait * 86400:
            disarm_auto_merge(bump["pr"], repo)
            bump["autoMerge"] = False
            bump["detail"] = "auto-merge waits for the cooldown from first sighting"
            return
    runtime.run(["gh", "pr", "merge", str(bump["pr"]), "-R", repo, "--auto", "--squash"])
    bump["autoMerge"] = True


def publish_bump(
    bump: dict[str, Any],
    rows: list[dict[str, Any]],
    out: Path,
    repo: str,
    base: str,
    app_slug: str,
    workflow_url: str,
    results: dict[str, Any],
    base_branch: str,
) -> None:
    branch = bump["branch"]
    title = pr_title(bump, rows)
    bump["tagCooldown"] = tag_cooldown(rows)
    prs = own_prs(branch, repo, app_slug)
    tip = branch_tip(repo, branch, f"{app_slug}[bot]")
    marker = TARGETS_MARKER.search(prs[0].get("body") or "") if prs else None
    if (
        prs
        and tip
        and marker
        and marker.group(1) == bump["targets"]
        and prs[0]["mergeable"] != "CONFLICTING"
    ):
        bump["outcome"], bump["pr"] = "already-open", prs[0]["number"]
        arm_auto_merge(bump, rows, repo, tip)
        if prs[0]["mergeable"] == "UNKNOWN":
            unknown = f"mergeable still UNKNOWN after {MERGEABLE_TRIES} reads"
            bump["detail"] = "; ".join(filter(None, (bump.get("detail"), unknown)))
        return
    commit = signed_commit(bump, out, repo, base, title, results["policy"])
    update_ref(repo, branch, tip["sha"] if tip else "0" * 40, commit["sha"])
    body = out / "bumps" / bump["name"] / "body.md"
    body.parent.mkdir(parents=True, exist_ok=True)
    text = pr_body(bump, rows, workflow_url, results["policy"], results["prNotes"])
    body.write_text(text, encoding="utf-8")
    if prs:
        number = prs[0]["number"]
        runtime.run(
            [
                *["gh", "pr", "edit", str(number), "-R", repo],
                *["--title", title, "--body-file", str(body)],
            ]
        )
        bump["outcome"] = "pr-updated"
    else:
        url = runtime.run(
            [
                *["gh", "pr", "create", "-R", repo, "--base", base_branch],
                *["--head", branch],
                *["--title", title, "--body-file", str(body)],
            ]
        ).strip()
        number = int(url.rsplit("/", 1)[-1])
        bump["outcome"] = "pr-opened"
    bump["pr"] = number
    arm_auto_merge(bump, rows, repo, commit)


def branch_tip(repo: str, branch: str, app_login: str) -> dict[str, Any] | None:
    """{sha, date} of the branch tip when this bot made it; None when absent.

    Fails on a tip carrying anyone else's commit.
    """
    proc = runtime.run_raw(["gh", "api", f"repos/{repo}/branches/{branch}", "--jq", ".commit"])
    if proc.returncode != 0:
        if "HTTP 404" in proc.stderr:
            return None
        raise BumpError(f"could not read {branch}: {proc.stderr.strip()}")
    tip: dict[str, Any] = json.loads(proc.stdout)
    author: dict[str, Any] = tip.get("author") or {}
    login = author.get("login")
    if login != app_login or tip["commit"]["committer"]["email"] != SIGNER_EMAIL:
        raise BumpError(
            f"{branch} carries a commit not made by {app_login}; merge or delete it, then re-run"
        )
    return {"sha": tip["sha"], "date": tip["commit"]["committer"]["date"]}


def signed_commit(
    bump: dict[str, Any], out: Path, repo: str, base: str, title: str, policy_path: str
) -> dict[str, Any]:
    """Create the GitHub-signed commit; returns its {sha, date}."""
    files = out / "bumps" / bump["name"] / "files"
    entries: list[dict[str, str]] = []
    index = out / "bumps" / bump["name"] / "index"
    env = {"GIT_INDEX_FILE": str(index)}
    runtime.run(["git", "read-tree", base], env=env)
    for i, path in enumerate(bump["paths"]):
        content = runtime.read_exact(files / str(i))
        staged = runtime.run(["git", "ls-files", "-s", "--", path]).split()
        mode = staged[0] if staged else "100644"
        entries.append({"path": path, "mode": mode, "type": "blob", "content": content})
        blob = runtime.run(["git", "hash-object", "-w", "--stdin"], input_text=content).strip()
        runtime.run(
            ["git", "update-index", "--add", "--cacheinfo", f"{mode},{blob},{path}"],
            env=env,
        )
    expected = runtime.run(["git", "write-tree"], env=env).strip()
    base_tree = runtime.run(["git", "rev-parse", f"{base}^{{tree}}"]).strip()
    tree = json.loads(
        runtime.run(
            ["gh", "api", f"repos/{repo}/git/trees", "--input", "-"],
            input_text=json.dumps({"base_tree": base_tree, "tree": entries}),
        )
    )["sha"]
    if tree != expected:
        raise BumpError(f"GitHub's tree {tree} differs from the local tree {expected}")
    message = f"{title}\n\nOpened by the version-bump bot under {policy_path}.\n"
    commit = json.loads(
        runtime.run(
            ["gh", "api", f"repos/{repo}/git/commits", "--input", "-"],
            input_text=json.dumps(
                {"message": message, "tree": tree, "parents": [base]}
            ),
        )
    )
    if (
        not commit["verification"]["verified"]
        or commit["committer"]["email"] != SIGNER_EMAIL
    ):
        raise BumpError(
            f"commit {commit['sha']} came back unsigned or not committed by GitHub"
        )
    return {"sha": commit["sha"], "date": commit["committer"]["date"]}


def update_ref(repo: str, branch: str, before: str, after: str) -> None:
    node = runtime.run(["gh", "api", f"repos/{repo}", "--jq", ".node_id"]).strip()
    query = (
        "mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {"
        " updateRefs(input: {repositoryId: $repo, refUpdates: [{name: $name, beforeOid: $before,"
        " afterOid: $after, force: true}]}) { clientMutationId } }"
    )
    runtime.run(
        [
            *["gh", "api", "graphql", "-f", f"query={query}", "-f", f"repo={node}"],
            *["-f", f"name=refs/heads/{branch}", "-f", f"before={before}"],
            *["-f", f"after={after}"],
        ]
    )


def close_stale(bump: dict[str, Any], repo: str, app_slug: str) -> None:
    """Close the bot's pull request for pins now current; its branch goes with it."""
    branch = bump["branch"]
    branch_tip(repo, branch, f"{app_slug}[bot]")
    if bump["stalePr"] not in {p["number"] for p in own_prs(branch, repo, app_slug)}:
        raise BumpError(f"#{bump['stalePr']} is not this bot's pull request")
    number = str(bump["stalePr"])
    comment = (
        "Every pin in this bump is at its newest release past the cooldown, or its move"
        " now lands in its group's pull request; closing."
    )
    runtime.run(
        [
            "gh",
            "pr",
            "close",
            number,
            "-R",
            repo,
            "--comment",
            comment,
            "--delete-branch",
        ]
    )
    bump["outcome"], bump["pr"] = "stale-pr-closed", bump["stalePr"]


def checked_out_default_branch(repo: str, head: str) -> str:
    """The default branch; refuses a checkout with commits that branch does not have.

    Each bump commit is parented on the checkout and opened against the default branch, so
    a checkout ahead of it would carry those commits into the auto-merged pull request.
    """
    branch = runtime.run(["gh", "api", f"repos/{repo}", "--jq", ".default_branch"]).strip()
    compare = f"repos/{repo}/compare/{branch}...{head}"
    ahead = int(runtime.run(["gh", "api", compare, "--jq", ".ahead_by"]).strip())
    if ahead:
        raise SystemExit(
            f"publish needs a checkout of {branch}: HEAD is {ahead} commit(s) ahead of it"
        )
    return branch


def cmd_publish(args: argparse.Namespace) -> int:
    out = Path(args.out).resolve()
    results = json.loads((out / "results.json").read_text(encoding="utf-8"))
    repo = os.environ["GITHUB_REPOSITORY"]
    base = runtime.run(["git", "rev-parse", "HEAD"]).strip()
    base_branch = checked_out_default_branch(repo, base)
    workflow_url = os.environ.get("RUN_URL", "the version-bump workflow")
    for bump in results["bumps"]:
        if bump.get("outcome") not in {"prepared", "stale-pr"}:
            continue
        rows = [
            r
            for r in results["tools"]
            if r.get("bump") == bump["name"] and r.get("outcome") == "prepared"
        ]
        try:
            if bump["outcome"] == "stale-pr":
                close_stale(bump, repo, args.app_slug)
            else:
                publish_bump(
                    bump,
                    rows,
                    out,
                    repo,
                    base,
                    args.app_slug,
                    workflow_url,
                    results,
                    base_branch,
                )
        except Exception as exc:  # noqa: BLE001  # recorded as this bump's failure
            bump["outcome"], bump["detail"] = "failed", failure_text(exc)
        for r in rows:
            r["outcome"], r["pr"] = bump["outcome"], bump.get("pr")
            if bump.get("detail"):
                r["detail"] = bump["detail"]
        print(
            json.dumps(
                {k: bump.get(k) for k in ("name", "targets", "outcome", "pr", "detail")}
            ),
            flush=True,
        )
    write_results(out, results)
    return 0


def cmd_summary(args: argparse.Namespace) -> int:
    results = json.loads((Path(args.out) / "results.json").read_text(encoding="utf-8"))
    lines = [
        "## Version bumps",
        "",
        "| " + " | ".join(SUMMARY_COLUMNS) + " |",
        "|" + "---|" * len(SUMMARY_COLUMNS),
    ]
    for r in results["tools"]:
        cooldown = (
            f"{r['cooldownDays']}d{' (held)' if r.get('cooldownApplied') else ''}"
            if "cooldownDays" in r
            else ""
        )
        outcome = r.get("outcome", "")
        if r.get("pr"):
            outcome += f" #{r['pr']}"
        if r.get("detail"):
            outcome += f": {r['detail']}"
        latest = r.get("latest", "")
        if r.get("latestOutsideLine"):
            latest += f" ({r['latestOutsideLine']} outside the pinned line)"
        cells = [
            r["tool"],
            r.get("current", ""),
            latest,
            (r.get("latestDate") or "")[:10],
            r.get("target") or "",
            str(r.get("daysBehind", "")),
            cooldown,
            r.get("exception") or "",
            outcome.replace("|", "\\|"),
        ]
        lines.append("| " + " | ".join(cells) + " |")
    text = "\n".join(lines) + "\n"
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with Path(target).open("a", encoding="utf-8") as fh:
            fh.write(text)
    else:
        print(text)
    deferred = {
        r["tool"]: r.get("detail", "")
        for r in results["tools"]
        if r.get("outcome") == "deferred"
    }
    if deferred:
        reasons = "; ".join(dict.fromkeys(deferred.values()))
        print(
            f"::error::Version bump deferred by a GitHub rate limit for: {', '.join(deferred)}"
            f" ({reasons})",
            file=sys.stderr,
        )
    failed = [r["tool"] for r in results["tools"] if r.get("outcome") == "failed"]
    failed += [
        f"bump {b['name']}"
        for b in results.get("bumps", [])
        if b.get("outcome") == "failed"
    ]
    if failed:
        print(
            f"::error::Version bump failed for: {', '.join(dict.fromkeys(failed))}",
            file=sys.stderr,
        )
    return 1 if failed or deferred else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("--policy", required=True, help="policy file, relative to the root")
    p.add_argument("--out", required=True)
    p.add_argument("--only", default="", help="comma-separated tool or group names")
    p.add_argument(
        "--dry-run", action="store_true", help="resolve and verify, write nothing"
    )
    p.add_argument("--now", help="ISO time to judge cooldowns against (tests)")
    p.set_defaults(func=cmd_prepare)
    p = sub.add_parser("publish")
    p.add_argument("--out", required=True)
    p.add_argument("--app-slug", required=True)
    p.set_defaults(func=cmd_publish)
    p = sub.add_parser("summary")
    p.add_argument("--out", required=True)
    p.set_defaults(func=cmd_summary)
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
