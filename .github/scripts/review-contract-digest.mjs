import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { compareCodeUnits } from "#automation-core";

const TEST_FILE_RE = /\.test\.[^/]+$/u;
const CODE_FILE_RE = /\.(?:cjs|js|mjs|mts|ts)$/u;
const RELATIVE_IMPORT_RE =
  /(?:(?:from|import)\s+|(?:import|require)\(\s*)["'](\.\.?\/[^"']+)["']/gu;
const SCRIPTS_IMPORT_RE =
  /(?:(?:from|import)\s+|(?:import|require)\(\s*)["']#scripts\/([^"']+)["']/gu;
const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const REVIEW_CONTRACT_STATIC_FILES = Object.freeze([
  ".github/workflows/review-pull-request.yml",
  ".github/workflows/_resolve-pr-context.yml",
  ".github/workflows/_partitioned-agent-stage.yml",
  ".github/workflows/_execute-agent.yml",
  ".github/scripts/automation-pr-diff-stage.sh",
  ".github/scripts/agent-stage-normalize-outputs.sh",
  ".github/actions/run-automation-core/action.yml",
  ".github/actions/run-automation-core/cli.ts",
]);

const REVIEW_CONTRACT_ENTRY_MODULES = Object.freeze([
  ".github/scripts/automation-pr-review-state.mjs",
  ".github/scripts/automation-pr-review-ops.mjs",
  ".github/scripts/stage-pr-payloads.mjs",
  ".github/scripts/partitioned-leg-ops.mjs",
  ".github/scripts/stage-security-coverage.mjs",
  ".github/actions/run-automation-core/commands/adapters.ts",
  ".github/actions/run-automation-core/commands/config.ts",
  ".github/actions/run-automation-core/commands/policy-classifier.ts",
  ".github/actions/run-automation-core/commands/pr-diff.ts",
  ".github/actions/run-automation-core/commands/pr-pipeline.ts",
  ".github/actions/run-automation-core/commands/pr-verdicts.ts",
  ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
]);

const REVIEW_CONTRACT_DIRS = Object.freeze([
  ".github/actions/publish-pr-verdict",
  ".github/actions/resolve-incremental-review",
  ".github/actions/collect-pr-review-context",
  ".github/actions/collect-review-standards",
  ".github/actions/publish-pr-context",
  ".github/actions/publish-agent-output",
  "packages/automation-core/src/capabilities/pull-request-review",
  "packages/automation-core/src/capabilities/diff-partitioning",
  "packages/automation-core/src/capabilities/merge-risk-classifier",
  "packages/automation-core/src/capabilities/merge-risk-policy",
  "packages/automation-core/src/capabilities/policy-cascade",
  "packages/automation-core/src/shared",
]);

function walkContractDirectory(rootDir, relDir, out) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Missing review capability contract directory: ${relDir}`);
  }
  const beforeCount = out.length;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkContractDirectory(rootDir, childRel, out);
    } else if (entry.isFile() && !TEST_FILE_RE.test(entry.name)) {
      out.push(childRel);
    }
  }
  if (out.length === beforeCount) {
    throw new Error(`Empty review capability contract directory: ${relDir}`);
  }
}

function resolveImportCandidate(rootDir, fromAbs, spec) {
  const base = spec.startsWith("#scripts/")
    ? path.join(rootDir, ".github/scripts", spec.slice("#scripts/".length))
    : path.resolve(path.dirname(fromAbs), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.js`,
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const rel = path.relative(rootDir, candidate).replaceAll("\\", "/");
      if (!rel.startsWith("..") && !TEST_FILE_RE.test(rel)) return rel;
    }
  }
  return "";
}

function extractDirectLocalImports(rootDir, absFile) {
  const source = fs.readFileSync(absFile, "utf8");
  const targets = [];
  for (const [pattern, prefix] of [
    [RELATIVE_IMPORT_RE, ""],
    [SCRIPTS_IMPORT_RE, "#scripts/"],
  ]) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const targetRel = resolveImportCandidate(rootDir, absFile, `${prefix}${match[1]}`);
      if (targetRel) targets.push(targetRel);
    }
  }
  return targets;
}

function walkTransitiveLocalImports(rootDir, seedModules, collected) {
  const visited = new Set();
  const queue = [...seedModules];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!rel || visited.has(rel)) continue;
    visited.add(rel);
    collected.add(rel);
    if (!CODE_FILE_RE.test(rel)) continue;
    for (const targetRel of extractDirectLocalImports(rootDir, path.join(rootDir, rel))) {
      if (!visited.has(targetRel)) queue.push(targetRel);
    }
  }
}

export function collectReviewContractPaths(rootDir = DEFAULT_REPO_ROOT) {
  const collected = new Set();
  for (const relFile of [...REVIEW_CONTRACT_STATIC_FILES, ...REVIEW_CONTRACT_ENTRY_MODULES]) {
    const absFile = path.join(rootDir, relFile);
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      throw new Error(`Missing review capability contract file: ${relFile}`);
    }
    collected.add(relFile);
  }
  const dirFiles = [];
  for (const relDir of REVIEW_CONTRACT_DIRS) {
    walkContractDirectory(rootDir, relDir, dirFiles);
  }
  for (const relFile of dirFiles) collected.add(relFile);
  const importSeeds = [
    ...REVIEW_CONTRACT_ENTRY_MODULES,
    ...dirFiles.filter((f) => CODE_FILE_RE.test(f)),
  ];
  walkTransitiveLocalImports(rootDir, importSeeds, collected);
  return Object.freeze([...collected].sort(compareCodeUnits));
}

export function computeReviewContractDigest(rootDir = DEFAULT_REPO_ROOT) {
  const paths = collectReviewContractPaths(rootDir);
  const hash = createHash("sha256");
  for (const relPath of paths) {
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
