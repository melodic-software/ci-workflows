import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { compareCodeUnits } from "#automation-core";

import { collectReferencedFiles, listContractDirectory } from "./review-contract-closure.mjs";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const REVIEW_ENTRY_WORKFLOW = ".github/workflows/review-pull-request.yml";

const REVIEW_RUNTIME_MANIFESTS = Object.freeze([
  ".node-version",
  "package.json",
  "package-lock.json",
  "packages/automation-core/package.json",
]);

const AUTOMATION_CORE_SOURCE_DIR = "packages/automation-core/src";

export function collectReviewContractPaths(rootDir = DEFAULT_REPO_ROOT) {
  const collected = collectReferencedFiles(rootDir, [
    REVIEW_ENTRY_WORKFLOW,
    ...REVIEW_RUNTIME_MANIFESTS,
    ...listContractDirectory(rootDir, AUTOMATION_CORE_SOURCE_DIR),
  ]);
  return Object.freeze([...collected].sort(compareCodeUnits));
}

export function computeReviewContractDigest(rootDir = DEFAULT_REPO_ROOT) {
  const hash = createHash("sha256");
  for (const relPath of collectReviewContractPaths(rootDir)) {
    const bytes = fs.readFileSync(path.join(rootDir, relPath));
    hash.update(relPath, "utf8");
    hash.update("\0", "utf8");
    hash.update(String(bytes.length), "utf8");
    hash.update("\0", "utf8");
    hash.update(bytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}
