import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { compareCodeUnits } from "#automation-core";

const TEST_FILE_RE = /(?:\.test\.|(?:^|-)test-helpers\.)[^/]+$/u;
const CODE_FILE_RE = /\.(?:cjs|js|mjs|mts|ts)$/u;
const RELATIVE_IMPORT_RE =
  /(?:(?:from|import)\s+|(?:import|require)\(\s*)["'](\.\.?\/[^"']+)["']/gu;
const SCRIPTS_IMPORT_RE =
  /(?:(?:from|import)\s+|(?:import|require)\(\s*)["']#scripts\/([^"']+)["']/gu;
const ACTIONS_IMPORT_RE =
  /(?:(?:from|import)\s+|(?:import|require)\(\s*)["']#actions\/([^"']+)["']/gu;
const LOCAL_ACTION_USE_RE = /^\s*(?:-\s*)?uses:\s*\$\/(\.github\/actions\/[A-Za-z0-9._-]+)/gmu;
const SCRIPT_REF_RE = /^\s*script:\s*['"]?([A-Za-z0-9._:-]+)['"]?\s*$/gmu;
const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const REVIEW_CONTRACT_WORKFLOWS = Object.freeze([
  ".github/workflows/review-pull-request.yml",
  ".github/workflows/_resolve-pr-context.yml",
  ".github/workflows/_partitioned-agent-stage.yml",
  ".github/workflows/_execute-agent.yml",
]);

const REVIEW_CONTRACT_MANIFESTS = Object.freeze([
  "package.json",
  "package-lock.json",
  "packages/automation-core/package.json",
]);

const REVIEW_CONTRACT_DISPATCH_ACTIONS = new Set([
  ".github/actions/run-automation-core",
  ".github/actions/run-automation-script",
]);

const REVIEW_CONTRACT_ENTRY_MODULES = Object.freeze([
  ".github/scripts/automation-pr-review-state.mjs",
  ".github/scripts/automation-pr-review-ops.mjs",
  ".github/scripts/stage-pr-payloads.mjs",
  ".github/scripts/partitioned-leg-ops.mjs",
  ".github/scripts/stage-security-coverage.mjs",
  ".github/scripts/stage-workflow-payload.mjs",
  ".github/actions/run-automation-core/commands/adapters.ts",
  ".github/actions/run-automation-core/commands/config.ts",
  ".github/actions/run-automation-core/commands/policy-classifier.ts",
  ".github/actions/run-automation-core/commands/pr-diff.ts",
  ".github/actions/run-automation-core/commands/pr-pipeline.ts",
  ".github/actions/run-automation-core/commands/pr-verdicts.ts",
  ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
]);

const REVIEW_CONTRACT_CORE_DIRS = Object.freeze([
  "packages/automation-core/src/capabilities/pull-request-review",
  "packages/automation-core/src/capabilities/diff-partitioning",
  "packages/automation-core/src/capabilities/merge-risk-classifier",
  "packages/automation-core/src/capabilities/merge-risk-policy",
  "packages/automation-core/src/capabilities/policy-cascade",
  "packages/automation-core/src/shared",
]);

function walkDirectory(rootDir, relDir, out, { recursive = true } = {}) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Missing review capability contract directory: ${relDir}`);
  }
  const beforeCount = out.length;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (recursive) walkDirectory(rootDir, childRel, out, { recursive });
    } else if (entry.isFile() && !TEST_FILE_RE.test(entry.name)) {
      out.push(childRel);
    }
  }
  if (out.length === beforeCount) {
    throw new Error(`Empty review capability contract directory: ${relDir}`);
  }
}

function resolveImportCandidate(rootDir, fromAbs, spec) {
  let base;
  if (spec.startsWith("#scripts/")) {
    base = path.join(rootDir, ".github/scripts", spec.slice("#scripts/".length));
  } else if (spec.startsWith("#actions/")) {
    base = path.join(rootDir, ".github/actions", spec.slice("#actions/".length));
  } else {
    base = path.resolve(path.dirname(fromAbs), spec);
  }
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
    [ACTIONS_IMPORT_RE, "#actions/"],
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

const NAMESPACED_SCRIPT_MAP = Object.freeze({
  "partitioned-stage:select-pending": ".github/scripts/partitioned-leg-ops.mjs",
  "pr-review:collect-owner-release": ".github/scripts/collect-owner-release.mjs",
  "pr-review:fetch-metadata": ".github/scripts/automation-pr-review-ops.mjs",
  "pr-review:publish-verdict": ".github/scripts/automation-pr-review-ops.mjs",
  "pr-review:resolve-incremental-state": ".github/scripts/automation-pr-review-state.mjs",
});

function resolveReferencedScriptPath(rootDir, scriptName) {
  if (scriptName.startsWith("stage-workflow-payload:")) {
    return ".github/scripts/stage-workflow-payload.mjs";
  }
  if (Object.hasOwn(NAMESPACED_SCRIPT_MAP, scriptName)) {
    return NAMESPACED_SCRIPT_MAP[scriptName];
  }
  if (scriptName.includes(":")) {
    throw new Error(`Unmapped review contract script reference: ${scriptName}`);
  }
  const candidate = `.github/scripts/${scriptName}`;
  if (!fs.existsSync(path.join(rootDir, candidate))) {
    throw new Error(`Missing review contract script file: ${candidate}`);
  }
  return candidate;
}

function scanYamlForActionsAndScripts(rootDir, yamlRel, actionQueue, collected, importSeeds) {
  const text = fs.readFileSync(path.join(rootDir, yamlRel), "utf8");
  LOCAL_ACTION_USE_RE.lastIndex = 0;
  for (const match of text.matchAll(LOCAL_ACTION_USE_RE)) {
    actionQueue.push(match[1]);
  }
  SCRIPT_REF_RE.lastIndex = 0;
  for (const match of text.matchAll(SCRIPT_REF_RE)) {
    const scriptRel = resolveReferencedScriptPath(rootDir, match[1]);
    if (scriptRel) {
      collected.add(scriptRel);
      if (CODE_FILE_RE.test(scriptRel)) importSeeds.push(scriptRel);
    }
  }
}

function collectWorkflowActionClosure(rootDir, collected, importSeeds) {
  const actionQueue = [];
  const visitedActions = new Set();
  for (const wfRel of REVIEW_CONTRACT_WORKFLOWS) {
    scanYamlForActionsAndScripts(rootDir, wfRel, actionQueue, collected, importSeeds);
  }
  while (actionQueue.length > 0) {
    const actionDir = actionQueue.shift();
    if (!actionDir || visitedActions.has(actionDir)) continue;
    visitedActions.add(actionDir);
    const isDispatchAction = REVIEW_CONTRACT_DISPATCH_ACTIONS.has(actionDir);
    const actionFiles = [];
    walkDirectory(rootDir, actionDir, actionFiles, { recursive: !isDispatchAction });
    for (const relFile of actionFiles) {
      collected.add(relFile);
      if (!isDispatchAction && CODE_FILE_RE.test(relFile)) {
        importSeeds.push(relFile);
      }
    }
    const actionYaml = `${actionDir}/action.yml`;
    if (fs.existsSync(path.join(rootDir, actionYaml))) {
      scanYamlForActionsAndScripts(rootDir, actionYaml, actionQueue, collected, importSeeds);
    }
  }
}

export function collectReviewContractPaths(rootDir = DEFAULT_REPO_ROOT) {
  const collected = new Set();
  for (const relFile of [
    ...REVIEW_CONTRACT_WORKFLOWS,
    ...REVIEW_CONTRACT_MANIFESTS,
    ...REVIEW_CONTRACT_ENTRY_MODULES,
  ]) {
    const absFile = path.join(rootDir, relFile);
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      throw new Error(`Missing review capability contract file: ${relFile}`);
    }
    collected.add(relFile);
  }
  const importSeeds = [...REVIEW_CONTRACT_ENTRY_MODULES];
  collectWorkflowActionClosure(rootDir, collected, importSeeds);
  for (const relDir of REVIEW_CONTRACT_CORE_DIRS) {
    const dirFiles = [];
    walkDirectory(rootDir, relDir, dirFiles);
    for (const relFile of dirFiles) {
      collected.add(relFile);
      if (CODE_FILE_RE.test(relFile)) importSeeds.push(relFile);
    }
  }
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
