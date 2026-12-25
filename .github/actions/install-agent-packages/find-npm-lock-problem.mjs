import fs from "node:fs";
import path from "node:path";

import {
  lockfileProblem,
  manifestProblem,
} from "../check-static-analysis/tools/package-policy.mjs";

const policy = { allowRootFields: true, allowBundled: true };
const dir = process.argv[2] ?? ".";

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

function findProblem() {
  if (hasSymlinkSegment(dir)) return `${dir} is reached through a link`;
  const manifestPath = path.join(dir, "package.json");
  const lockPath = path.join(dir, "package-lock.json");
  if (!isRegularFile(manifestPath)) return `${manifestPath} is not there`;
  if (!isRegularFile(lockPath)) return `${lockPath} is not a regular file`;
  return (
    manifestProblem(fs.readFileSync(manifestPath, "utf8"), policy) ||
    lockfileProblem(fs.readFileSync(lockPath, "utf8"), policy)
  );
}

process.stdout.write(findProblem());
