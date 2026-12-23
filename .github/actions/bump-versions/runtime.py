"""Shared runtime helpers, exceptions and per-run state for bump-versions."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar, cast

VERSION_RE = re.compile(r"([0-9]+(?:\.[0-9]+)*)(?:\+[0-9]+)?")
HEX = {"sha256": 64, "sha512": 128}
CURL_OPTIONS = [
    *["--connect-timeout", "10", "--max-time", "300"],
    *["--proto", "=https", "--retry", "3"],
]
UNDATED = dt.datetime.max.replace(tzinfo=dt.UTC)
GITHUB_COMMITTER = "noreply@github.com"
"""Committer email of a commit GitHub itself made and signed (API commit, squash merge)."""

T = TypeVar("T")


class BumpError(Exception):
    """A tool's bump cannot proceed; recorded as that tool's failed outcome."""


class RateLimitedError(Exception):
    """GitHub or the winget CDN kept rate-limiting past the run's retries or wait budget; the
    tool is deferred, not failed."""


def failure_text(exc: Exception) -> str:
    """A BumpError's own message; any other exception also names its type."""
    return str(exc) if isinstance(exc, BumpError) else f"{type(exc).__name__}: {exc}"


@dataclass
class RunContext:
    """Per-run mutable state: GitHub REST call counter and per-source caches and throttles."""

    api_calls: Counter[str] = field(default_factory=Counter)
    _state: dict[str, Any] = field(default_factory=dict)

    def state(self, key: str, factory: Callable[[], T]) -> T:
        if key not in self._state:
            self._state[key] = factory()
        return cast("T", self._state[key])


def parse_version(text: str) -> tuple[int, ...] | None:
    """Numeric dotted version in ASCII digits, or None for anything else (prereleases, and any
    text or newline after the version, included).

    A numeric build suffix (Temurin's `25.0.5+8`) is accepted and, as in SemVer, ignored for order.
    """
    match = VERSION_RE.fullmatch(text)
    return tuple(int(p) for p in match.group(1).split(".")) if match else None


def parse_date(text: str) -> dt.datetime:
    return dt.datetime.fromisoformat(text)


def read_exact(path: Path) -> str:
    """The file's text with its line endings unchanged."""
    return path.read_bytes().decode("utf-8")


def write_exact(path: Path, text: str) -> None:
    path.write_bytes(text.encode("utf-8"))


def file_digest(path: Path, algo: str) -> str:
    return hashlib.new(algo, path.read_bytes()).hexdigest()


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


def nupkg_hash_matches(data: bytes, package_hash: str, algo: str) -> bool:
    """PSGallery and NuGet PackageHash: base64 digest of the .nupkg bytes."""
    digest = hashlib.new(algo.lower(), data).digest()
    return base64.b64encode(digest).decode() == package_hash


def run_raw(
    args: list[str], *, env: dict[str, str] | None = None, input_text: str | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 -- argv comes from fixed tool names and policy/registry values passed as separate arguments
        args,
        check=False,
        capture_output=True,
        text=True,
        input=input_text,
        env={**os.environ, **(env or {})},
    )


def run(
    args: list[str], *, env: dict[str, str] | None = None, input_text: str | None = None
) -> str:
    proc = run_raw(args, env=env, input_text=input_text)
    if proc.returncode != 0:
        raise BumpError(
            f"{' '.join(args[:3])} failed ({proc.returncode}): {proc.stderr.strip()[-400:]}"
        )
    return proc.stdout


def gh_json(path: str, ctx: RunContext | None = None) -> Any:
    if ctx is not None:
        ctx.api_calls["rest"] += 1
    return json.loads(run(["gh", "api", path]))


def gh_response(
    path: str, ctx: RunContext | None = None
) -> tuple[int, dict[str, str], str]:
    """One REST read with its status and lower-cased headers, error statuses included."""
    if ctx is not None:
        ctx.api_calls["rest"] += 1
    proc = run_raw(["gh", "api", "--include", path])
    head, *rest = re.split(r"\r?\n\r?\n", proc.stdout, maxsplit=1)
    body = rest[0] if rest else ""
    lines = head.splitlines()
    found = re.match(r"HTTP/\S+ (\d{3})", lines[0]) if lines else None
    if not found:
        raise BumpError(
            f"gh api {path} failed ({proc.returncode}): {proc.stderr.strip()[-400:]}"
        )
    headers = {
        k.strip().lower(): v.strip()
        for k, _, v in (ln.partition(":") for ln in lines[1:])
    }
    return int(found[1]), headers, body


def yq_json(path: str, file: Path) -> Any:
    return json.loads(run(["yq", "-o=json", path, str(file)]))


def yq_line(path: str, file: Path) -> int:
    return int(run(["yq", f"{path} | line", str(file)]).strip())


def fetch(url: str, dest: Path, cacert: Path | None = None) -> Path:
    args = ["curl", "-fsSL", *CURL_OPTIONS, "-o", str(dest)]
    if cacert:
        args += ["--cacert", str(cacert)]
    run([*args, url])
    return dest


def http_text(url: str, accept: str | None = None) -> str:
    args = ["curl", "-fsSL", *CURL_OPTIONS]
    if accept:
        args += ["-H", f"Accept: {accept}"]
    return run([*args, url])


def http_json(url: str, accept: str | None = None) -> Any:
    return json.loads(http_text(url, accept))
