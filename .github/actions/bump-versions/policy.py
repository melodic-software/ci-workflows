"""Policy loading, cooldown selection, grouping and branch naming for bump-versions."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, cast

import advisories as advisories_mod
import runtime
from runtime import BumpError, parse_version
from sources.base import Release

BRANCH_PREFIX = "version-bump/"
STANDARDS_REPOSITORY = "melodic-software/standards"
STANDARDS_DEPENDABOT_POLICY = "components/dependabot-policy/policy.json"
AUTOMATION_JSON = Path("automation.json")
SOURCE_CONTROL = Path("docs/conventions/source-control.yaml")
DOWNLOAD_STANDARDS = Path(__file__).resolve().parent.parent / "download-standards"
COOLDOWN_CLASSES = ("own", "patch", "minor", "major")
TRUST_TIERS = frozenset({"own", "platform", "ecosystem", "community"})
FAST_TRACK_TIERS = frozenset({"own", "platform", "ecosystem"})
LINE_WIDTHS = {"major": 1, "any-minor": 1, "minor": 2}
ENTRY_KEYS = frozenset(
    {"each", "where", "key", "file", "version", "source", "overrides"}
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
    """A tool's own cooldownDays (an each record's, through its entry's overrides) wins for
    every change class; it is also the wait auto-merge repeats from the bot's commit for an
    author-dated source (tag_cooldown), so it sets both clocks."""
    if "cooldownDays" in tool:
        return int(tool["cooldownDays"])
    days = policy["cooldownDays"]
    if tool["class"] == "own":
        return int(days["own"])
    return int(days[change_class(current, candidate)])


def in_line(
    current: tuple[int, ...], candidate: tuple[int, ...], line: str | None
) -> bool:
    """line major and any-minor keep the first number, minor the first two; None allows any
    release.

    Below 1.0 the minor number is the breaking one, so line major keeps it too; any-minor
    does not, so a 0.x tool takes every minor and only 1.0 is held back.
    """
    width = LINE_WIDTHS[line] if line else 0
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
    beyond_line_ready: Release | None = None
    bypass: tuple[str, ...] = ()
    newer: tuple[Release, ...] = ()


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

    def newest_past_cooldown(candidates: list[Release]) -> Release | None:
        return next(
            (
                r
                for r in candidates
                if (now - r.date).total_seconds()
                >= cooldown_days(policy, tool, current, r.version) * 86400
            ),
            None,
        )

    newer = [r for r in above if in_line(cur, parse_version(r.version) or (), line)]
    beyond = [
        r for r in above if not in_line(cur, parse_version(r.version) or (), line)
    ]
    beyond_line = beyond[0] if beyond else None
    beyond_line_ready = newest_past_cooldown(beyond)
    if not newer:
        return Selection(None, None, None, 0, beyond_line, beyond_line_ready)
    latest = newer[0]
    chosen = newest_past_cooldown(newer)
    oldest = min(newer, key=lambda r: r.date)
    return Selection(
        latest,
        chosen,
        oldest,
        cooldown_days(policy, tool, current, latest.version),
        beyond_line,
        beyond_line_ready,
        newer=tuple(newer),
    )


def security_fix(
    sel: Selection,
    current: str,
    advisories: Sequence[dict[str, Any]],
    package: advisories_mod.Package,
) -> Selection:
    """sel, choosing instead the oldest release that fixes the GitHub-reviewed advisories
    naming package and affecting the pin (advisories.fixing_release) when it is newer than the
    release past its cooldown; bypass then names those advisories."""
    fix, fixed = advisories_mod.fixing_release(sel.newer, current, advisories, package)
    if fix is None or (
        sel.chosen is not None and sel.newer.index(fix) >= sel.newer.index(sel.chosen)
    ):
        return sel
    return replace(sel, chosen=fix, bypass=tuple(fixed))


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


def days_between(earlier: dt.datetime | None, now: dt.datetime) -> int:
    return 0 if earlier is None else max(0, (now - earlier).days)


def iso(d: dt.datetime | None) -> str | None:
    return None if d is None or d.year == dt.MAXYEAR else d.isoformat()


def parse_batch_mode(raw: Any) -> str:
    """Normalize a policy/CLI batch setting to '', 'repo', or 'ecosystem'."""
    if raw is None or raw is False:
        return ""
    if raw is True:
        return "repo"
    text = str(raw).strip().lower()
    if text in {"", "false", "0"}:
        return ""
    if text in {"true", "1", "repo"}:
        return "repo"
    if text == "ecosystem":
        return "ecosystem"
    raise SystemExit(
        f"invalid batch mode {raw!r}; expected false, true, repo, or ecosystem"
    )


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


def batch_units(
    tools: dict[str, dict[str, Any]], batch_mode: str = ""
) -> dict[str, list[str]]:
    """Bump name -> its tools under batch_mode ('', 'repo', or 'ecosystem')."""
    if not batch_mode:
        return group_units(tools)
    if batch_mode == "repo":
        return {"batch": list(tools)} if tools else {}
    if batch_mode == "ecosystem":
        units: dict[str, list[str]] = {}
        for name, tool in tools.items():
            source = tool.get("source")
            source_type = source.get("type") if isinstance(source, dict) else None
            ecosystem = str(tool.get("ecosystem") or source_type or "other")
            units.setdefault(f"batch-{ecosystem}", []).append(name)
        return units
    raise SystemExit(
        f"invalid batch mode {batch_mode!r}; expected false, true, repo, or ecosystem"
    )


def targets_marker(rows: list[dict[str, Any]]) -> str:
    return ",".join(f"{r['tool']}={r['target']}" for r in rows)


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


def is_major(row: dict[str, Any]) -> bool:
    return change_class(row["current"], row["target"]) == "major"


def is_major_gte_one(row: dict[str, Any]) -> bool:
    """True when the bump crosses a major boundary (0.x -> 1.0+ or >=1.0 major)."""
    cur, new = parse_version(row["current"]), parse_version(row["target"])
    if cur is None or new is None:
        return True
    return cur[0] != new[0]


def effective_trust_tier(entry: dict[str, Any]) -> str:
    """Resolved trust tier for a tool or bump row; defaults to community for third-party."""
    tier = entry.get("trustTier")
    if isinstance(tier, str) and tier in TRUST_TIERS:
        return tier
    return "own" if entry.get("class") == "own" else "community"


def validate_trust_tiers(tools: dict[str, dict[str, Any]]) -> None:
    """Fail when any tool sets an unrecognized trustTier value."""
    for name, tool in tools.items():
        if "trustTier" not in tool:
            continue
        tier = tool["trustTier"]
        if not isinstance(tier, str) or tier not in TRUST_TIERS:
            allowed = ", ".join(sorted(TRUST_TIERS))
            raise SystemExit(
                f"{name}: invalid trustTier {tier!r}; expected one of {allowed}"
            )


def validate_lines(tools: dict[str, dict[str, Any]], policy_path: Path) -> None:
    """Fail when any tool sets a line that names no release line."""
    for name, tool in tools.items():
        if "line" not in tool:
            continue
        line = tool["line"]
        if not isinstance(line, str) or line not in LINE_WIDTHS:
            raise SystemExit(
                f"{policy_path}: tool {name}: line {line!r} is not one of"
                f" {', '.join(sorted(LINE_WIDTHS))}. Set the one that names the releases this"
                " tool may take; deleting line is not a fix, because it allows every release"
            )


def standards_checkout() -> Path:
    """This job's checkout of melodic-software/standards at STANDARDS_REF (download-standards)."""
    return Path(runtime.run(["bash", str(DOWNLOAD_STANDARDS / "checkout.sh")]).strip())


def _read_standards_source() -> str:
    try:
        automation_text = AUTOMATION_JSON.read_text(encoding="utf-8")
    except FileNotFoundError:
        automation_text = ""
    if automation_text:
        try:
            doc = json.loads(automation_text)
        except json.JSONDecodeError:
            doc = None
        conventions = doc.get("conventions") if isinstance(doc, dict) else None
        repo = (
            conventions.get("standardsRepository")
            if isinstance(conventions, dict)
            else None
        )
        if isinstance(repo, str) and repo.strip():
            return automation_text
    try:
        return SOURCE_CONTROL.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""


def standards_cooldown_days(
    policy_path: Path,
    *,
    checkout: Callable[[], Path] | None = None,
) -> dict[str, int]:
    """cooldownDays from the standards dependabot-policy, read only from the standards
    repository named by automation.json or source-control.yaml (download-standards/named.sh);
    a run in the standards repository reads its own files."""
    if os.environ.get("GITHUB_REPOSITORY") == STANDARDS_REPOSITORY:
        get_checkout = Path.cwd
    else:
        source_control = _read_standards_source()
        named = runtime.run_raw(
            ["bash", str(DOWNLOAD_STANDARDS / "named.sh")], input_text=source_control
        )
        if named.returncode != 0:
            raise SystemExit(
                f"{policy_path} sets no cooldownDays and {named.stderr.strip()}, so no"
                " dependabot policy is read"
            )
        get_checkout = checkout or standards_checkout
    try:
        path = get_checkout() / STANDARDS_DEPENDABOT_POLICY
    except BumpError as exc:
        raise SystemExit(
            f"the standards dependabot policy could not be read: {exc}"
        ) from None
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


def check_branches(tools: dict[str, dict[str, Any]], batch_mode: str = "") -> None:
    """Fail when two units would share a branch: a bump of either would overwrite the other.

    Every group and every tool (which a major or changed-manifest move splits out onto its
    own branch) gets a branch; branch_name folds `/` and illegal ref characters, so two
    different names can land on one.
    """
    owners: dict[str, str] = {}
    unit_names = batch_units(tools, batch_mode) if batch_mode else group_units(tools)
    for name in sorted({*unit_names, *group_units(tools), *tools}):
        branch = branch_name(name)
        if owners.setdefault(branch, name) != name:
            raise SystemExit(
                f"{owners[branch]} and {name} would both bump on {branch}; rename one"
            )


def expand_each(tools: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Each `each:` entry as one tool per record of its list, named <entry>/<record key>.

    `where` keeps the records whose fields equal every value it names; a record's pin is
    `<each>[<index>].<version>` in the entry's file, edited by that path when the file is
    JSON (eachRecord), since records can share a version string. Records are third-party
    unless the entry sets a class. `overrides` maps a record key to tool keys for that record
    alone, such as `cooldownDays: 1` for an official vendor's package or the `advisoryPackage`
    its reviewed advisories name; a key naming no record in the list fails the policy.
    """
    out: dict[str, dict[str, Any]] = {}
    for name, entry in tools.items():
        if "each" not in entry:
            out[name] = entry
            continue
        listed: Any = runtime.yq_json(entry["each"], Path(entry["file"]))
        if not isinstance(listed, list):
            raise SystemExit(
                f"{name}: {entry['each']} in {entry['file']} is not a list"
            )
        records = cast("list[dict[str, Any]]", listed)
        where: dict[str, Any] = entry.get("where", {})
        overrides: dict[str, dict[str, Any]] = entry.get("overrides", {})
        unknown = sorted(set(overrides) - {r.get(entry["key"]) for r in records})
        if unknown:
            raise SystemExit(
                f"{name}: overrides name no record in {entry['file']}: {', '.join(unknown)}"
            )
        fixed = sorted({k for o in overrides.values() for k in o} & ENTRY_KEYS)
        if fixed:
            raise SystemExit(f"{name}: overrides cannot set {', '.join(fixed)}")
        base = {
            k: v
            for k, v in entry.items()
            if k not in {"each", "where", "key", "overrides"}
        }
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
                **overrides.get(record[entry["key"]], {}),
                "version": f"{entry['each']}[{i}].{entry['version']}",
                "source": {**entry["source"], "package": record[entry["key"]]},
                "eachRecord": True,
            }
    return out


def load_policy(
    path: Path,
    *,
    checkout: Callable[[], Path] | None = None,
) -> dict[str, Any]:
    """The version-bump policy; its own cooldownDays wins over the standards org policy's."""
    policy: dict[str, Any] = runtime.yq_json(".", path)
    policy["_dir"] = path.resolve().parent
    if "cooldownDays" not in policy:
        policy["cooldownDays"] = standards_cooldown_days(path, checkout=checkout)
    if "tools" in policy:
        batch_mode = parse_batch_mode(policy.get("batch"))
        policy["tools"] = expand_each(policy["tools"])
        validate_trust_tiers(policy["tools"])
        validate_lines(policy["tools"], path)
        check_branches(policy["tools"], batch_mode=batch_mode)
    return policy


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
