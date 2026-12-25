import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseUvLock } from "../check-static-analysis/tools/pinned-packages.mjs";

function hasSymlinkSegment(relPath) {
  const parts = relPath.split("/");
  let current = ".";
  for (const part of parts) {
    if (!part || part === ".") continue;
    current = current === "." ? part : path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return true;
  }
  return false;
}

function listLockFiles() {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", ":(glob)**/uv.lock", ":(exclude).automation-context"],
    { encoding: "utf8" },
  );
  return files.split("\0").filter(Boolean);
}

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseVersionTuple(raw) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareTuples(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function matchesWildcard(current, rawTarget) {
  const parts = rawTarget.replace(/\.\*$/u, "").split(".").map(Number);
  return parts.every((num, idx) => current[idx] === num);
}

const VERSION_OPS = Object.freeze({
  "===": (cmp) => cmp === 0,
  "==": (cmp) => cmp === 0,
  "!=": (cmp) => cmp !== 0,
  ">=": (cmp) => cmp >= 0,
  "<=": (cmp) => cmp <= 0,
  ">": (cmp) => cmp > 0,
  "<": (cmp) => cmp < 0,
});

function matchesSingleClause(current, clause) {
  const match = /^(===|==|!=|<=|>=|~=|<(?!>)|>)\s*([\d.]+(?:\.\*)?)$/u.exec(clause.trim());
  if (!match) return true;
  const [, op, rawTarget] = match;
  if (rawTarget.endsWith(".*")) {
    const eq = matchesWildcard(current, rawTarget);
    return op === "!=" ? !eq : op === "==" || op === "===" ? eq : true;
  }
  const target = parseVersionTuple(rawTarget);
  if (!target) return true;
  if (op === "~=") {
    const segs = rawTarget.split(".").length;
    const upper = segs <= 2 ? [target[0] + 1, 0, 0] : [target[0], target[1] + 1, 0];
    return compareTuples(current, target) >= 0 && compareTuples(current, upper) < 0;
  }
  const fn = VERSION_OPS[op];
  return fn ? fn(compareTuples(current, target)) : true;
}

function extractRequiresPython(text) {
  const header = text.split(/^\[\[package\]\]\s*$/mu)[0] ?? "";
  return /^requires-python\s*=\s*"([^"\r\n]+)"/mu.exec(header)?.[1]?.trim() ?? "";
}

function isCompatibleWithPython(requiresPython, uvPython) {
  if (!requiresPython || !uvPython) return true;
  const current = parseVersionTuple(uvPython);
  if (!current) return true;
  return requiresPython
    .split(",")
    .filter((clause) => clause.trim() !== "")
    .every((clause) => matchesSingleClause(current, clause));
}

function exportOneLock(lockFile, index, outDir, uvPython) {
  if (hasControlChar(lockFile)) {
    throw new Error("a tracked uv.lock path contains control characters");
  }
  if (hasSymlinkSegment(lockFile)) {
    throw new Error(`${lockFile} is reached through a link`);
  }
  const stat = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`${lockFile} is not a regular file`);
  }
  const text = fs.readFileSync(lockFile, "utf8");
  const requiresPython = extractRequiresPython(text);
  if (!isCompatibleWithPython(requiresPython, uvPython)) {
    process.stderr.write(
      `::notice::Skipping ${lockFile}: requires-python "${requiresPython}" excludes pinned Python ${uvPython}.\n`,
    );
    return null;
  }
  const parsed = parseUvLock(text);
  if (parsed.problem) {
    throw new Error(`${lockFile}: ${parsed.problem}`);
  }
  if (parsed.packages.length === 0) return null;
  fs.writeFileSync(
    path.join(outDir, `lock-${index}.txt`),
    `${parsed.packages.join("\n")}\n`,
    "utf8",
  );
  return `${index}\t${path.posix.dirname(lockFile)}`;
}

function exportLocks(outDir) {
  const lockFiles = listLockFiles();
  if (lockFiles.length === 0) return;
  const uvPython = process.env.UV_PYTHON ?? "";
  const manifest = [];
  for (const [index, lockFile] of lockFiles.entries()) {
    const entry = exportOneLock(lockFile, index, outDir, uvPython);
    if (entry !== null) manifest.push(entry);
  }
  if (manifest.length > 0) {
    fs.writeFileSync(path.join(outDir, "manifest.tsv"), `${manifest.join("\n")}\n`, "utf8");
  }
}

const [command, target] = process.argv.slice(2);
try {
  if (command !== "export" || !target) throw new Error("usage: python-lock.mjs export <dir>");
  exportLocks(target);
} catch (error) {
  process.stdout.write(error.message);
}
