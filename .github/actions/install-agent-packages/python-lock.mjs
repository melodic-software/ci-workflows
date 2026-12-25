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

function exportLocks(outDir) {
  const lockFiles = listLockFiles();
  if (lockFiles.length === 0) return;
  const manifest = [];
  for (const [index, lockFile] of lockFiles.entries()) {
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
    const parsed = parseUvLock(fs.readFileSync(lockFile, "utf8"));
    if (parsed.problem) {
      throw new Error(`${lockFile}: ${parsed.problem}`);
    }
    if (parsed.packages.length === 0) continue;
    const reqPath = path.join(outDir, `lock-${index}.txt`);
    fs.writeFileSync(reqPath, `${parsed.packages.join("\n")}\n`, "utf8");
    manifest.push(`${index}\t${path.posix.dirname(lockFile)}`);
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
