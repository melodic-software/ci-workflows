from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import runtime
from runtime import BumpError

PinPath = str | dict[str, str]


def locate_line(text: str, path: str, old: str, hint: int) -> int:
    value = rf"(?<![\w.\-]){re.escape(old)}(?![\w.\-])"
    m = re.search(r"\.(?:([A-Za-z_][\w-]*)|\"([^\"]+)\")(?:\[\d+\])?$", path)
    if m:
        key = re.escape(m.group(1) or m.group(2))
        quoted = rf"['\"]?{key}['\"]?\s*:"
        block = rf"^\s*(?:-\s+)?{quoted}.*{value}"
        flow = rf"^\s*(?:-\s+)?(?:[^{{#]*:\s*)?\{{(?:.*,)?\s*{quoted}\s*['\"]?{value}['\"]?\s*[,}}]"
        pattern = re.compile(f"{block}|{flow}")
    else:
        pattern = re.compile(rf"^\s*-\s+['\"]?{value}['\"]?\s*(?:#.*)?$")
    found = [i + 1 for i, s in enumerate(text.splitlines()) if pattern.match(s)]
    if len(found) == 1:
        return found[0]
    if hint in found:
        return hint
    raise BumpError(f"cannot place {path} = {old!r} on one line ({len(found)} found)")


def regex_pin(text: str, pattern: str) -> tuple[str, int]:
    compiled = re.compile(pattern)
    found = [
        (m, i + 1) for i, s in enumerate(text.splitlines()) if (m := compiled.search(s))
    ]
    if compiled.groups != 1 or len(found) != 1:
        raise BumpError(
            f"{pattern!r} must have one capture group and match one line ({len(found)} found)"
        )
    return found[0][0].group(1), found[0][1]


def replace_on_line(text: str, line: int, old: str, new: str) -> str:
    lines = text.splitlines(keepends=True)
    target = lines[line - 1]
    if target.count(old) != 1:
        raise BumpError(
            f"line {line} holds {old!r} {target.count(old)} times, expected once"
        )
    lines[line - 1] = target.replace(old, new)
    return "".join(lines)


def json_value_span(text: str, path: str) -> tuple[int, int]:
    steps = re.findall(r'\.([A-Za-z_][\w-]*)|\."([^"]+)"|\[(\d+)\]', path)
    if (
        "".join(f".{k}" if k else f'."{q}"' if q else f"[{i}]" for k, q, i in steps)
        != path
    ):
        raise BumpError(f"{path} is not a plain key and index path a JSON pin can use")
    decoder = json.JSONDecoder()

    def skip(pos: int, chars: str = " \t\r\n") -> int:
        while pos < len(text) and text[pos] in chars:
            pos += 1
        return pos

    pos = skip(0)
    for key, quoted, index in steps:
        opener = "[" if index else "{"
        if text[pos : pos + 1] != opener:
            raise BumpError(f"{path}: expected {opener} at offset {pos}")
        pos, n = skip(pos + 1), 0
        while True:
            if text[pos : pos + 1] in "]}":
                raise BumpError(f"{path} is not in the file")
            if index:
                found = n == int(index)
            else:
                name, pos = decoder.raw_decode(text, pos)
                pos = skip(skip(pos), ":")
                pos = skip(pos)
                found = name == (key or quoted)
            if found:
                break
            pos = skip(skip(decoder.raw_decode(text, pos)[1]), ",")
            pos, n = skip(pos), n + 1
    value, end = decoder.raw_decode(text, pos)
    if not isinstance(value, str):
        raise BumpError(f"{path} is not a string scalar")
    return pos, end


def _require_string_scalar(path: str, file: Path) -> str:
    old = runtime.yq_json(path, file)
    if not isinstance(old, str):
        raise BumpError(f"{path} is not a string scalar in {file}")
    return old


@dataclass(frozen=True)
class RegexPin:
    file: Path
    pattern: str

    @property
    def label(self) -> str:
        return self.pattern

    def read(self) -> str:
        return regex_pin(runtime.read_exact(self.file), self.pattern)[0]

    def plan(self, new: str) -> PinEdit:
        old, line = regex_pin(runtime.read_exact(self.file), self.pattern)
        return PinEdit(pin=self, old=old, new=new, line=line)

    def splice(self, text: str, edit: PinEdit) -> str:
        if edit.line is None:
            raise BumpError(f"regex pin {self.pattern!r} has no line number")
        spliced = replace_on_line(text, edit.line, edit.old, edit.new)
        found = [
            m[1] for s in spliced.splitlines() if (m := re.search(self.pattern, s))
        ]
        if found != [edit.new]:
            raise BumpError(
                f"{edit.new!r} would not read back through {self.pattern!r}"
            )
        return spliced


@dataclass(frozen=True)
class YqLinePin:
    file: Path
    path: str

    @property
    def label(self) -> str:
        return self.path

    def read(self) -> Any:
        return runtime.yq_json(self.path, self.file)

    def plan(self, new: str) -> PinEdit:
        text = runtime.read_exact(self.file)
        old = _require_string_scalar(self.path, self.file)
        line = locate_line(text, self.path, old, runtime.yq_line(self.path, self.file))
        return PinEdit(pin=self, old=old, new=new, line=line)

    def splice(self, text: str, edit: PinEdit) -> str:
        if edit.line is None:
            raise BumpError(f"yq pin {self.path} has no line number")
        return replace_on_line(text, edit.line, edit.old, edit.new)


@dataclass(frozen=True)
class JsonPathPin:
    file: Path
    path: str

    @property
    def label(self) -> str:
        return self.path

    def read(self) -> Any:
        return runtime.yq_json(self.path, self.file)

    def plan(self, new: str) -> PinEdit:
        text = runtime.read_exact(self.file)
        old = _require_string_scalar(self.path, self.file)
        json_value_span(text, self.path)
        return PinEdit(pin=self, old=old, new=new, line=None)

    def splice(self, text: str, edit: PinEdit) -> str:
        start, end = json_value_span(text, self.path)
        return text[:start] + json.dumps(edit.new) + text[end:]


Pin = RegexPin | YqLinePin | JsonPathPin


@dataclass(frozen=True)
class PinEdit:
    pin: Pin
    old: str
    new: str
    line: int | None = None

    @property
    def file(self) -> Path:
        return self.pin.file

    @property
    def label(self) -> str:
        return self.pin.label

    def to_result(self) -> dict[str, str]:
        return {"path": self.label, "old": self.old, "new": self.new}


def pin_for(path: PinPath, file: Path | str, *, by_path: bool = False) -> Pin:
    target = Path(file)
    if isinstance(path, dict):
        return RegexPin(target, path["regex"])
    if by_path and target.suffix == ".json":
        return JsonPathPin(target, path)
    return YqLinePin(target, path)


def read_pin(path: PinPath, file: Path | str) -> Any:
    return pin_for(path, file).read()


def rewrite(edits: Sequence[PinEdit]) -> None:
    for file in dict.fromkeys(e.file for e in edits):
        text = runtime.read_exact(file)
        for edit in (e for e in edits if e.file == file):
            if edit.old == edit.new:
                continue
            text = edit.pin.splice(text, edit)
        runtime.write_exact(file, text)
