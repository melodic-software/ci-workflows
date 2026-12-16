"""Auto-discovered registry of bump-versions source types.

Adding a source type requires only adding one module in this package that defines a
module-level ``SOURCE: SourceType``.
"""

from __future__ import annotations

import importlib
import pkgutil
from collections.abc import Iterable
from typing import Any

from runtime import BumpError

from sources.base import Release, SourceType

SOURCES: dict[str, SourceType] = {}


def load_sources(
    package_paths: Iterable[str] | None = None,
    package_name: str = __name__,
) -> dict[str, SourceType]:
    """Discover every source module exporting ``SOURCE`` under ``package_paths``."""
    registry: dict[str, SourceType] = {}
    paths = list(__path__) if package_paths is None else list(package_paths)
    for info in pkgutil.iter_modules(paths):
        if info.name.startswith("_") or info.name == "base":
            continue
        module = importlib.import_module(f"{package_name}.{info.name}")
        source = getattr(module, "SOURCE", None)
        if isinstance(source, SourceType):
            if source.name in registry:
                raise BumpError(f"duplicate source type {source.name}")
            registry[source.name] = source
    return registry


def reload() -> dict[str, SourceType]:
    """Refresh ``SOURCES`` in place from the discovered source modules."""
    discovered = load_sources()
    SOURCES.clear()
    SOURCES.update(discovered)
    return SOURCES


def source_type(source: dict[str, Any]) -> SourceType:
    """Resolve ``source['type']`` or fail with a consistent ``BumpError``."""
    kind = source.get("type")
    if not isinstance(kind, str) or kind not in SOURCES:
        raise BumpError(f"unknown source type {kind}")
    return SOURCES[kind]


def author_dated() -> frozenset[str]:
    """Names of source types whose release dates are set by commit authors."""
    return frozenset(name for name, st in SOURCES.items() if st.author_dated)


reload()

__all__ = [
    "SOURCES",
    "Release",
    "SourceType",
    "author_dated",
    "load_sources",
    "reload",
    "source_type",
]
