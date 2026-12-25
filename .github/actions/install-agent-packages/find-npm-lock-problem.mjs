import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  lockfileProblem,
  manifestProblem,
} from "../check-static-analysis/tools/package-policy.mjs";

const policy = { allowRootFields: true, allowBundled: true };
const dir = process.argv[2] ?? ".";
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const TARBALL_SPEC_PATTERN = /\.(?:tgz|tar(?:\.gz)?)$/iu;
const SKIP_EXIT_CODE = 2;

function hasSymlinkSegment(targetDir) {
  if (targetDir === "." || targetDir === "") return false;
  let current = ".";
  for (const part of targetDir.split(path.sep)) {
    if (!part || part === ".") continue;
    current = current === "." ? part : path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return true;
  }
  return false;
}

function isRegularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink());
}

function isInRepoLocalFileSpec(targetDir, spec) {
  if (typeof spec !== "string" || !spec.startsWith("file:")) return false;
  const rawTarget = spec.slice("file:".length);
  if (
    rawTarget === "" ||
    rawTarget.includes("\0") ||
    TARBALL_SPEC_PATTERN.test(rawTarget) ||
    path.isAbsolute(rawTarget) ||
    /^[a-zA-Z]:/u.test(rawTarget)
  ) {
    return false;
  }
  const rel = path.relative(process.cwd(), path.resolve(targetDir, rawTarget));
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return !hasSymlinkSegment(rel);
}

function normalizeLocalPath(rawPath) {
  const normalized = path.posix.normalize(rawPath);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

function collectNestedLocalFileDeps(targetDir, manifest) {
  const localDeps = [];
  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
      if (!isInRepoLocalFileSpec(targetDir, spec)) return null;
      localDeps.push({
        field,
        name,
        spec,
        target: normalizeLocalPath(spec.slice("file:".length)),
      });
    }
  }
  return localDeps;
}

function parseLockInputs(manifestText, lockText) {
  try {
    const manifest = JSON.parse(manifestText);
    const lock = JSON.parse(lockText);
    if (
      manifest &&
      typeof manifest === "object" &&
      lock &&
      typeof lock === "object" &&
      lock.packages &&
      typeof lock.packages === "object"
    ) {
      return { manifest, lock };
    }
  } catch {
    return null;
  }
  return null;
}

function isStrippableLocalLockEntry(key, entry, specByName, targetByNormalized) {
  if (!entry || typeof entry !== "object") return false;
  if (manifestProblem(JSON.stringify(entry), policy) !== "") return false;
  if (key.startsWith("node_modules/")) {
    const match = specByName.get(key.slice("node_modules/".length));
    const resolved = typeof entry.resolved === "string" ? entry.resolved : "";
    if (!match || !resolved) return false;
    if (resolved.startsWith("file:")) {
      return normalizeLocalPath(resolved.slice("file:".length)) === match.target;
    }
    return (
      typeof entry.link === "boolean" && entry.link && normalizeLocalPath(resolved) === match.target
    );
  }
  return targetByNormalized.has(normalizeLocalPath(key));
}

function sanitizeLocalFileCopies(manifest, lock, localDeps) {
  const manifestCopy = structuredClone(manifest);
  const lockCopy = structuredClone(lock);
  const specByName = new Map();
  const targetByNormalized = new Set();
  const rootEntry = lockCopy.packages[""];

  for (const { field, name, spec, target } of localDeps) {
    manifestCopy[field][name] = "0.0.0";
    specByName.set(name, { spec, target });
    targetByNormalized.add(target);
    if (rootEntry && typeof rootEntry === "object" && rootEntry[field]?.[name] === spec) {
      rootEntry[field][name] = "0.0.0";
    }
  }

  for (const [key, entry] of Object.entries(lockCopy.packages)) {
    if (key !== "" && isStrippableLocalLockEntry(key, entry, specByName, targetByNormalized)) {
      delete lockCopy.packages[key];
    }
  }

  return { manifestCopy, lockCopy };
}

function trySkipNestedLocalFileLock(targetDir, manifestText, lockText) {
  if (targetDir === "." || targetDir === "") return null;
  const parsed = parseLockInputs(manifestText, lockText);
  if (!parsed) return null;
  const localDeps = collectNestedLocalFileDeps(targetDir, parsed.manifest);
  if (!localDeps || localDeps.length === 0) return null;

  const { manifestCopy, lockCopy } = sanitizeLocalFileCopies(
    parsed.manifest,
    parsed.lock,
    localDeps,
  );
  const remainingProblem =
    manifestProblem(JSON.stringify(manifestCopy), policy) ||
    lockfileProblem(JSON.stringify(lockCopy), policy);
  if (remainingProblem) return null;

  const labels = localDeps.map(({ field, name }) => `${field}.${name}`);
  return `Skipping ${targetDir}/package-lock.json: local in-repo file: dependencies (${labels.join(", ")}) are not installed under --allow-file=none.`;
}

function findProblem() {
  if (hasSymlinkSegment(dir)) return `${dir} is reached through a link`;
  const manifestPath = path.join(dir, "package.json");
  const lockPath = path.join(dir, "package-lock.json");
  if (!isRegularFile(manifestPath)) return `${manifestPath} is not there`;
  if (!isRegularFile(lockPath)) return `${lockPath} is not a regular file`;
  const manifestText = fs.readFileSync(manifestPath, "utf8");
  const lockText = fs.readFileSync(lockPath, "utf8");
  const problem = manifestProblem(manifestText, policy) || lockfileProblem(lockText, policy);
  if (!problem) return "";
  const skipNotice = trySkipNestedLocalFileLock(dir, manifestText, lockText);
  if (skipNotice) {
    const escapedNotice = skipNotice
      .replace(/%/gu, "%25")
      .replace(/\r/gu, "%0D")
      .replace(/\n/gu, "%0A");
    process.stderr.write(`::notice::${escapedNotice}\n`);
    process.exitCode = SKIP_EXIT_CODE;
    return "";
  }
  return problem;
}

process.stdout.write(findProblem());
