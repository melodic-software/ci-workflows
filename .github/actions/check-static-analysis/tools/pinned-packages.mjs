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
  const parts = rawPath.split("/");
  return !parts.includes("..");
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

function formatUvMarkers(name, version, topSection) {
  const markers = extractTomlArrayStrings(topSection, "resolution-markers");
  if (markers.length === 0) return { clause: "" };
  const badMarker = markers.find((m) => !UV_MARKER.test(m));
  if (badMarker !== undefined) {
    return {
      problem: `${name}==${version} has an unsupported marker ${JSON.stringify(badMarker)}`,
      fault: "unpinned",
    };
  }
  return { clause: ` ; ${markers.map((m) => `(${m})`).join(" or ")}` };
}

function parseUvPackageBlock(block) {
  const topSection = block.split(/^\[/mu)[0];
  const name = /^name\s*=\s*"([^"]+)"/mu.exec(topSection)?.[1] ?? "";
  const version = /^version\s*=\s*"([^"]+)"/mu.exec(topSection)?.[1] ?? "";
  const sourceRaw = /^source\s*=\s*(.+)$/mu.exec(topSection)?.[1]?.trim() ?? "";
  if (!UV_PKG_NAME.test(name) || !UV_PKG_VERSION.test(version)) {
    return {
      problem: `invalid package entry (${JSON.stringify(name)}==${JSON.stringify(version)})`,
      fault: "unpinned",
    };
  }
  const localMatch = UV_LOCAL_SOURCE.exec(sourceRaw);
  if (localMatch) {
    return isSafeLocalSource(localMatch[1])
      ? { skip: true }
      : {
          problem: `${name}==${version} points to an unsafe local source ${sourceRaw}`,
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
  const markerResult = formatUvMarkers(name, version, topSection);
  if (markerResult.problem) return markerResult;
  const line = `${name}==${version}${markerResult.clause} ${wheelResult.hashes.join(" ")}`;
  return HASH_PINNED_PACKAGE.test(line)
    ? { line }
    : { problem: `${name}==${version} failed hash-pin validation`, fault: "unpinned" };
}

export function parseUvLock(text) {
  if (!text.trim()) return { packages: [] };
  const blocks = text.split(/^\[\[package\]\]\s*$/mu).slice(1);
  const packages = [];
  for (const block of blocks) {
    const parsed = parseUvPackageBlock(block);
    if (parsed.problem) return parsed;
    if (!parsed.skip && parsed.line) packages.push(parsed.line);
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
