import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { writeError } from "./step-log.mjs";

const HASH_PINNED_PACKAGE =
  /^[a-z\d][\w.-]*(?:\[[\w,.-]+\])?==[\w.!+]+(?: ?;[\w\s.'"<>=!~()*-]+)?(?: --hash=sha256:[\da-f]{64})+$/iu;
const UV_PKG_NAME = /^[a-z\d][\w.-]*$/iu;
const UV_PKG_VERSION = /^[\w.!+]+$/u;
const UV_WHEEL_HASH = /^sha256:[\da-f]{64}$/u;
const UV_PYPI_REGISTRY = "https://pypi.org/simple";
const UV_PYPI_FILES = "https://files.pythonhosted.org/";
const UV_MARKER = /^[\w\s.'"<>=!~()*-]+$/u;
const UV_LOCAL_SOURCE = /^\{\s*(?:virtual|editable)\s*=\s*"([^"]+)"\s*\}$/u;
const UV_REGISTRY_SOURCE = /^\{\s*registry\s*=\s*"([^"]+)"\s*\}$/u;
const MAX_DISJUNCTS = 32;
const MAX_MARKER_LENGTH = 2048;
const NO_SUCH_WHEEL = "No solution found when resolving dependencies";
const COMPILE = '"uv pip compile --generate-hashes requirements.in -o requirements.txt"';
const FIXES = Object.freeze({
  unpinned: `Fix: list the packages by name in requirements.in, without a URL, a path or an option such as -e, then write the file with ${COMPILE}. Not a fix: a "type: ignore" on the import.`,
  noWheel:
    "Fix: pin a version that has a wheel for this runner, with its hash, or another package if none has one. Not a fix: removing the pin or its hash.",
  notInstalled: `Fix: if a download failed, run the job again. Otherwise delete the file and write it with ${COMPILE}. Not a fix: removing the pin or its hash.`,
});
const UV_LOCK_FIXES = Object.freeze({
  unpinned:
    'Fix: list packages from public PyPI in pyproject.toml without git/URL sources or unsupported markers, then regenerate uv.lock with "uv lock". Not a fix: a "type: ignore" on the import.',
  noWheel:
    'Fix: pin a version in pyproject.toml that has a wheel for this runner and regenerate uv.lock with "uv lock", or use another package if none has one. Not a fix: removing the pin or its hash.',
  notInstalled:
    'Fix: if a download failed, run the job again. Otherwise check pyproject.toml and regenerate uv.lock with "uv lock". Not a fix: removing the pin or its hash.',
});

function parseRequirements(text) {
  return text
    .split(/\r\n?|\n/u)
    .map((line) => line.replace(/(?:^|\s)#.*$/u, "").trimEnd())
    .join("\n")
    .replaceAll("\\\n", " ")
    .split("\n")
    .map((entry) => entry.replaceAll(/\s+/gu, " ").trim())
    .filter((entry) => entry !== "");
}

function isSafeLocalSource(rawPath) {
  if (!rawPath || path.posix.isAbsolute(rawPath) || rawPath.includes("\\")) return false;
  return !rawPath.split("/").includes("..");
}

function extractTomlArrayBody(block, key) {
  const inline = new RegExp(`^${key}\\s*=\\s*\\[([^\\r\\n]*)\\]\\s*$`, "mu").exec(block);
  if (inline) return inline[1];
  const multi = new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)^\\]`, "mu").exec(block);
  return multi ? multi[1] : null;
}

function extractTomlArrayStrings(block, key) {
  const body = extractTomlArrayBody(block, key);
  if (body === null) return [];
  return [...body.matchAll(/"([^"\r\n]+)"/gu)].map(([, value]) => value.trim());
}

function extractWheelEntries(block) {
  const body = extractTomlArrayBody(block, "wheels");
  if (body === null || !body.trim()) return [];
  return [...body.matchAll(/\{([^{}\r\n]+)\}/gu)].map(([, inner]) => {
    const url = /\burl\s*=\s*"([^"]+)"/u.exec(inner)?.[1] ?? "";
    const hash = /\bhash\s*=\s*"([^"]+)"/u.exec(inner)?.[1] ?? "";
    return { url, hash };
  });
}

function extractEdgesFromText(text, edges) {
  for (const match of text.matchAll(/\{((?:[^{}\r\n]|\{[^{}\r\n]*\})+)\}/gu)) {
    const inner = match[1];
    if (/\burl\s*=/u.test(inner)) continue;
    const depName = /\bname\s*=\s*"([^"]+)"/u.exec(inner)?.[1];
    if (!depName) continue;
    const marker = /\bmarker\s*=\s*"([^"]+)"/u.exec(inner)?.[1] ?? null;
    edges.push({ to: depName.toLowerCase(), marker });
  }
}

function extractDependencyEdges(block, topSection) {
  const edges = [];
  const depsBody = extractTomlArrayBody(topSection, "dependencies");
  if (depsBody !== null) extractEdgesFromText(depsBody, edges);
  const subSections = block.split(/^(?=\[)/mu).slice(1);
  for (const sub of subSections) {
    const header = /^\[([^\]]+)\]/u.exec(sub)?.[1]?.trim() ?? "";
    if (header === "package.optional-dependencies" || header === "package.dev-dependencies") {
      extractEdgesFromText(sub, edges);
    }
  }
  return edges;
}

function collectUvWheelHashes(name, version, topSection) {
  const wheels = extractWheelEntries(topSection);
  if (wheels.length === 0) {
    return {
      problem: `${name}==${version} has no locked wheels`,
      fault: "noWheel",
    };
  }
  const hashes = [];
  for (const wheel of wheels) {
    if (!wheel.url.startsWith(UV_PYPI_FILES) || !UV_WHEEL_HASH.test(wheel.hash)) {
      return {
        problem: `${name}==${version} has an unverified wheel URL or hash`,
        fault: "unpinned",
      };
    }
    hashes.push(`--hash=${wheel.hash}`);
  }
  return { hashes: [...new Set(hashes)] };
}

function parseUvPackageBlock(block) {
  const topSection = block.split(/^\[/mu)[0];
  const name = /^name\s*=\s*"([^"]+)"/mu.exec(topSection)?.[1] ?? "";
  const version = /^version\s*=\s*"([^"]+)"/mu.exec(topSection)?.[1] ?? "";
  const sourceRaw = /^source\s*=\s*(.+)$/mu.exec(topSection)?.[1]?.trim() ?? "";
  const edges = extractDependencyEdges(block, topSection);
  const localMatch = UV_LOCAL_SOURCE.exec(sourceRaw);
  if (localMatch) {
    return isSafeLocalSource(localMatch[1])
      ? { skip: true, name: name.toLowerCase(), edges }
      : {
          problem: `${name || "(local)"} points to an unsafe local source ${sourceRaw}`,
          fault: "unpinned",
        };
  }
  if (!UV_PKG_NAME.test(name) || !UV_PKG_VERSION.test(version)) {
    return {
      problem: `invalid package entry (${JSON.stringify(name)}==${JSON.stringify(version)})`,
      fault: "unpinned",
    };
  }
  const regMatch = UV_REGISTRY_SOURCE.exec(sourceRaw);
  if (!regMatch || regMatch[1] !== UV_PYPI_REGISTRY) {
    return {
      problem: `${name}==${version} uses disallowed source ${sourceRaw || "(missing)"}`,
      fault: "unpinned",
    };
  }
  const wheelResult = collectUvWheelHashes(name, version, topSection);
  if (wheelResult.problem) return wheelResult;
  const resolutionMarkers = extractTomlArrayStrings(topSection, "resolution-markers");
  return {
    skip: false,
    name,
    key: name.toLowerCase(),
    version,
    hashes: wheelResult.hashes,
    resolutionMarkers,
    edges,
  };
}

function isSubset(small, large) {
  if (small.length > large.length) return false;
  const largeSet = new Set(large);
  return small.every((atom) => largeSet.has(atom));
}

function absorbDisjuncts(disjuncts) {
  const unique = new Map();
  for (const atoms of disjuncts) {
    const sorted = [...new Set(atoms)].sort((a, b) => a.localeCompare(b));
    if (sorted.length === 0) return null;
    unique.set(JSON.stringify(sorted), sorted);
  }
  const ordered = [...unique.values()].sort((a, b) => a.length - b.length);
  const minimal = [];
  for (const candidate of ordered) {
    if (!minimal.some((existing) => isSubset(existing, candidate))) {
      minimal.push(candidate);
    }
  }
  return minimal;
}

function buildIncomingEdges(entries) {
  const incoming = new Map();
  for (const entry of entries) {
    const from = entry.key ?? entry.name;
    for (const edge of entry.edges) {
      const list = incoming.get(edge.to) ?? [];
      list.push({ from, marker: edge.marker });
      incoming.set(edge.to, list);
    }
  }
  return incoming;
}

function appendParentDisjuncts(parentVal, marker, combined) {
  if (parentVal === null) {
    if (marker === null) return true;
    combined.push([marker]);
    return false;
  }
  for (const atoms of parentVal) {
    combined.push(marker === null ? atoms : [...atoms, marker]);
  }
  return false;
}

function resolveNodeDisjuncts(parents, nodeCond) {
  const combined = [];
  let reached = false;
  for (const { from, marker } of parents) {
    if (!nodeCond.has(from)) continue;
    reached = true;
    if (appendParentDisjuncts(nodeCond.get(from), marker, combined)) {
      return { value: null };
    }
  }
  if (!reached) return { value: undefined };
  const minimal = absorbDisjuncts(combined);
  if (minimal !== null && minimal.length > MAX_DISJUNCTS) {
    return { overflow: true };
  }
  return { value: minimal };
}

function sameDisjuncts(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function runEdgeMarkerPass(entries, incoming, nodeCond) {
  let changed = false;
  for (const entry of entries) {
    if (entry.skip) continue;
    const next = resolveNodeDisjuncts(incoming.get(entry.key) ?? [], nodeCond);
    if (next.overflow) {
      return {
        problem: `${entry.name}==${entry.version} has a marker condition that exceeds complexity limits`,
        fault: "unpinned",
      };
    }
    if (next.value !== undefined && !sameDisjuncts(nodeCond.get(entry.key), next.value)) {
      nodeCond.set(entry.key, next.value);
      changed = true;
    }
  }
  return { changed };
}

function formatDisjuncts(disjuncts) {
  if (!Array.isArray(disjuncts) || disjuncts.length === 0) return null;
  const formatted = disjuncts.map((atoms) => {
    const terms = atoms.map((atom) => `(${atom})`);
    return terms.length === 1 ? terms[0] : `(${terms.join(" and ")})`;
  });
  return formatted.join(" or ");
}

function computeIncomingEdgeMarkers(entries) {
  const incoming = buildIncomingEdges(entries);
  const nodeCond = new Map();
  for (const entry of entries) {
    if (entry.skip) nodeCond.set(entry.name, null);
  }
  for (let pass = 0; pass < entries.length + 1; pass += 1) {
    const step = runEdgeMarkerPass(entries, incoming, nodeCond);
    if (step.problem) return step;
    if (!step.changed) break;
  }
  const formatted = new Map();
  for (const [key, value] of nodeCond) {
    formatted.set(key, formatDisjuncts(value));
  }
  return { edgeMarkers: formatted };
}

function buildPinnedLine(entry, edgeCond) {
  const parts = [];
  if (entry.resolutionMarkers.length > 0) {
    parts.push(`(${entry.resolutionMarkers.map((m) => `(${m})`).join(" or ")})`);
  }
  if (edgeCond) parts.push(`(${edgeCond})`);
  const markerText = parts.join(" and ");
  if (markerText.length > MAX_MARKER_LENGTH) {
    return {
      problem: `${entry.name}==${entry.version} has a marker condition that exceeds complexity limits`,
      fault: "unpinned",
    };
  }
  if (markerText && !UV_MARKER.test(markerText)) {
    return {
      problem: `${entry.name}==${entry.version} has an unsupported marker ${JSON.stringify(markerText)}`,
      fault: "unpinned",
    };
  }
  const markerClause = markerText ? ` ; ${markerText}` : "";
  const line = `${entry.name}==${entry.version}${markerClause} ${entry.hashes.join(" ")}`;
  return HASH_PINNED_PACKAGE.test(line)
    ? { line }
    : {
        problem: `${entry.name}==${entry.version} failed hash-pin validation`,
        fault: "unpinned",
      };
}

export function parseUvLock(text) {
  if (!text.trim()) return { packages: [] };
  const blocks = text.split(/^\[\[package\]\]\s*$/mu).slice(1);
  const entries = [];
  for (const block of blocks) {
    const parsed = parseUvPackageBlock(block);
    if (parsed.problem) return parsed;
    entries.push(parsed);
  }
  const edgeResult = computeIncomingEdgeMarkers(entries);
  if (edgeResult.problem) return edgeResult;
  const packages = [];
  for (const entry of entries) {
    if (entry.skip) continue;
    const built = buildPinnedLine(entry, edgeResult.edgeMarkers.get(entry.key) ?? null);
    if (built.problem) return built;
    packages.push(built.line);
  }
  return { packages };
}

function installWheels(packages, installRoot, env) {
  const folder = fs.mkdtempSync(path.join(installRoot, "packages-"));
  const requirements = `${folder}.txt`;
  fs.writeFileSync(requirements, `${packages.join("\n")}\n`, "utf8");
  const [binary, ...args] = [
    "uv",
    "pip",
    "install",
    "--quiet",
    "--no-config",
    "--only-binary=:all:",
    "--require-hashes",
    "--no-compile-bytecode",
    `--prefix=${folder}`,
    `--requirements=${requirements}`,
  ];
  const { status, stderr, error } = spawnSync(binary, args, {
    cwd: installRoot,
    env,
    encoding: "utf8",
  });
  if (error) throw new Error(`uv did not start: ${error.message}`);
  if (status === 0) return { folder };
  return {
    problem: `uv could not install them: ${stderr.replaceAll(/\s+/gu, " ").trim()}`,
    fault: stderr.includes(NO_SUCH_WHEEL) ? "noWheel" : "notInstalled",
  };
}

function installPins(file, text, installRoot, env) {
  if (path.posix.basename(file) === "uv.lock") {
    const parsed = parseUvLock(text);
    if (parsed.problem) return parsed;
    if (parsed.packages.length === 0) return { folder: "" };
    return installWheels(parsed.packages, installRoot, env);
  }
  const packages = parseRequirements(text);
  if (packages.length === 0) return { folder: "" };
  const unpinned = packages.find((entry) => !HASH_PINNED_PACKAGE.test(entry));
  if (unpinned === undefined) return installWheels(packages, installRoot, env);
  return {
    problem: `${JSON.stringify(unpinned)} is not "name==version" with a sha256 hash`,
    fault: "unpinned",
  };
}

export function createPackageFolders(installRoot, env) {
  const folders = new Map();
  const install = ({ file, text, baseRef }) => {
    const { folder, problem, fault } = installPins(file, text, installRoot, env);
    if (folder !== undefined) return folder;
    const unseen = `ty does not see these packages, because ${problem}`;
    if (baseRef !== undefined) {
      writeError(`[notice] ${baseRef}:${file}: ${unseen}`);
      return "";
    }
    const fixes = path.posix.basename(file) === "uv.lock" ? UV_LOCK_FIXES : FIXES;
    const message = `${file}: ${unseen}. ${fixes[fault]}`;
    if (fault === "notInstalled") throw new Error(message);
    writeError(`[notice] ${message}`);
    return "";
  };
  return (pins) => {
    const key = JSON.stringify([pins.file, pins.text]);
    if (!folders.has(key)) folders.set(key, install(pins));
    return folders.get(key);
  };
}
