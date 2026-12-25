import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { writeError } from "./step-log.mjs";

const HASH_PINNED_PACKAGE =
  /^[a-z\d][\w.-]*(?:\[[\w,.-]+\])?==[\w.!+]+(?: ?;[\w\s.'"<>=!~()*]+)?(?: --hash=sha256:[\da-f]{64})+$/iu;
const UV_PKG_NAME = /^[a-z\d][\w.-]*$/iu;
const UV_PKG_VERSION = /^[\w.!+]+$/u;
const UV_WHEEL_HASH = /^sha256:[\da-f]{64}$/u;
const UV_PYPI_REGISTRY = "https://pypi.org/simple";
const UV_PYPI_FILES = "https://files.pythonhosted.org/";
const UV_MARKER = /^[\w\s.'"<>=!~()*]+$/u;
const UV_LOCAL_SOURCE = /^\{\s*(?:virtual|editable)\s*=\s*"([^"]+)"\s*\}$/u;
const UV_REGISTRY_SOURCE = /^\{\s*registry\s*=\s*"([^"]+)"\s*\}$/u;
const NO_SUCH_WHEEL = "No solution found when resolving dependencies";
const COMPILE = '"uv pip compile --generate-hashes requirements.in -o requirements.txt"';
const FIXES = Object.freeze({
  unpinned: `Fix: list the packages by name in requirements.in, without a URL, a path or an option such as -e, then write the file with ${COMPILE}. Not a fix: a "type: ignore" on the import.`,
  noWheel:
    "Fix: pin a version that has a wheel for this runner, with its hash, or another package if none has one. Not a fix: removing the pin or its hash.",
  notInstalled: `Fix: if a download failed, run the job again. Otherwise delete the file and write it with ${COMPILE}. Not a fix: removing the pin or its hash.`,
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

function extractDependencyEdges(block) {
  const edges = [];
  for (const match of block.matchAll(/\{((?:[^{}\r\n]|\{[^{}\r\n]*\})+)\}/gu)) {
    const inner = match[1];
    if (/\burl\s*=/u.test(inner)) continue;
    const depName = /\bname\s*=\s*"([^"]+)"/u.exec(inner)?.[1];
    if (!depName) continue;
    const marker = /\bmarker\s*=\s*"([^"]+)"/u.exec(inner)?.[1] ?? null;
    edges.push({ to: depName.toLowerCase(), marker });
  }
  return edges;
}

function collectUvWheelHashes(name, version, topSection) {
  const wheels = extractWheelEntries(topSection);
  if (wheels.length === 0) {
    return { problem: `${name}==${version} has no locked wheels`, fault: "noWheel" };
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
  const edges = extractDependencyEdges(block);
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

function combineEdgeCondition(parentCond, edgeMarker) {
  if (parentCond === null && edgeMarker === null) return null;
  if (parentCond === null) return `(${edgeMarker})`;
  if (edgeMarker === null) return parentCond;
  return `((${parentCond}) and (${edgeMarker}))`;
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

function resolveNodeCondition(parents, nodeCond) {
  const resolved = [];
  for (const { from, marker } of parents) {
    if (!nodeCond.has(from)) continue;
    const combined = combineEdgeCondition(nodeCond.get(from), marker);
    if (combined === null) return null;
    resolved.push(combined);
  }
  return resolved.length > 0 ? [...new Set(resolved)].join(" or ") : undefined;
}

function runEdgeMarkerPass(entries, incoming, nodeCond) {
  let changed = false;
  for (const entry of entries) {
    if (entry.skip) continue;
    const next = resolveNodeCondition(incoming.get(entry.key) ?? [], nodeCond);
    if (next !== undefined && nodeCond.get(entry.key) !== next) {
      nodeCond.set(entry.key, next);
      changed = true;
    }
  }
  return changed;
}

function computeIncomingEdgeMarkers(entries) {
  const incoming = buildIncomingEdges(entries);
  const nodeCond = new Map();
  for (const entry of entries) {
    if (entry.skip) nodeCond.set(entry.name, null);
  }
  for (let pass = 0; pass < entries.length + 1; pass += 1) {
    if (!runEdgeMarkerPass(entries, incoming, nodeCond)) break;
  }
  return nodeCond;
}

function buildPinnedLine(entry, edgeCond) {
  const parts = [];
  if (entry.resolutionMarkers.length > 0) {
    parts.push(`(${entry.resolutionMarkers.map((m) => `(${m})`).join(" or ")})`);
  }
  if (edgeCond) parts.push(`(${edgeCond})`);
  const markerText = parts.join(" and ");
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
    : { problem: `${entry.name}==${entry.version} failed hash-pin validation`, fault: "unpinned" };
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
  const edgeMarkers = computeIncomingEdgeMarkers(entries);
  const packages = [];
  for (const entry of entries) {
    if (entry.skip) continue;
    const built = buildPinnedLine(entry, edgeMarkers.get(entry.key) ?? null);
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
    const message = `${file}: ${unseen}. ${FIXES[fault]}`;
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
