/**
 * Shared helpers for `.github/actions/run-factory-core` subcommand modules.
 */

import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  CAPABILITY_TIER_NAMES,
  CAPABILITY_TIERS,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  EFFORT_ESCALATION,
  loadConfig,
} from "../../../../packages/factory-core/src/index.mjs";

export const BUNDLED_ROOT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
);

export const DEFAULT_STAGE_ROUTING = Object.freeze({
  intake: Object.freeze({
    tier: CAPABILITY_TIER_NAMES.FAST,
    model: CAPABILITY_TIERS.fast,
    effort: "medium",
    maxTurns: 20,
    prompt: "packages/factory-core/src/slices/intake/intake-triage.md",
  }),
  dossier: Object.freeze({
    tier: CAPABILITY_TIER_NAMES.FAST,
    model: CAPABILITY_TIERS.fast,
    effort: "medium",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/dossier/dossier-explore.md",
  }),
  work: Object.freeze({
    tier: CAPABILITY_TIER_NAMES.STRONG,
    model: CAPABILITY_TIERS.strong,
    effort: EFFORT_ESCALATION.workerStart,
    escalationEffort: EFFORT_ESCALATION.onFailure,
    escalateOn: Object.freeze(["deterministic-failure"]),
    maxTurns: 60,
    prompt: "packages/factory-core/src/slices/work/work-resolve.md",
    prePushSimplify: true,
  }),
  "code-review": Object.freeze({
    tier: CAPABILITY_TIER_NAMES.STRONG,
    model: CAPABILITY_TIERS.strong,
    effort: "high",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/pr-pipeline/code-review.md",
  }),
  "security-review": Object.freeze({
    tier: CAPABILITY_TIER_NAMES.FRONTIER,
    model: CAPABILITY_TIERS.frontier,
    effort: "high",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/pr-pipeline/security-review.md",
  }),
  "spec-verify": Object.freeze({
    tier: CAPABILITY_TIER_NAMES.STRONG,
    model: CAPABILITY_TIERS.strong,
    effort: "high",
    maxTurns: 30,
    prompt: "packages/factory-core/src/slices/pr-pipeline/spec-verify.md",
  }),
  unblock: Object.freeze({
    tier: CAPABILITY_TIER_NAMES.STRONG,
    model: CAPABILITY_TIERS.strong,
    effort: EFFORT_ESCALATION.workerStart,
    escalationEffort: EFFORT_ESCALATION.onFailure,
    escalateOn: Object.freeze(["deterministic-failure"]),
    maxTurns: 40,
    prompt: "packages/factory-core/src/slices/unblock/unblock-fix.md",
  }),
  sweep: Object.freeze({
    tier: CAPABILITY_TIER_NAMES.FAST,
    model: CAPABILITY_TIERS.fast,
    effort: "medium",
    maxTurns: 40,
    prompt: "packages/factory-core/src/slices/sweep/sweep-simplify.md",
  }),
});

/**
 * Append key-value pairs safely to `$GITHUB_OUTPUT`.
 * @param {Record<string, string>} outputs
 * @param {string | undefined} outputFile
 */
export function writeOutputs(outputs, outputFile) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const text = String(value);
    if (text.includes("\n") || text.includes("\r")) {
      const delimiter = `EOF_${key}_${process.pid}`;
      lines.push(`${key}<<${delimiter}`, text, delimiter);
    } else {
      lines.push(`${key}=${text}`);
    }
  }
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

/**
 * Resolve a safe relative path under `rootDir`, blocking path traversal and
 * symlink escapes via `realpathSync` on the target or its deepest existing ancestor.
 * @param {string} rootDir
 * @param {string} relativePath
 * @returns {string}
 */
export function safeResolveWithin(rootDir, relativePath) {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`path must be repository-relative: ${relativePath}`);
  }
  const base = realpathSync(path.resolve(rootDir));
  const target = path.resolve(base, relativePath);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error(`path escapes root directory: ${relativePath}`);
  }
  let probe = target;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (realProbe !== base && !realProbe.startsWith(`${base}${path.sep}`)) {
      throw new Error(`symlink path escapes root directory: ${relativePath}`);
    }
  }
  return target;
}

/**
 * Resolve a prompt or schema file from the consumer workspace (when permitted),
 * falling back to the bundled `ci-workflows` repository default.
 * @param {string} workspaceDir
 * @param {string} bundledRoot
 * @param {string} relativePath
 * @param {{ readonly allowWorkspaceOverride?: boolean }} [options]
 * @returns {string}
 */
export function resolvePromptOrSchemaFile(
  workspaceDir,
  bundledRoot,
  relativePath,
  { allowWorkspaceOverride = true } = {},
) {
  if (allowWorkspaceOverride) {
    const consumerPath = safeResolveWithin(workspaceDir, relativePath);
    if (existsSync(consumerPath)) {
      return consumerPath;
    }
  }
  const bundledPath = safeResolveWithin(bundledRoot, relativePath);
  if (existsSync(bundledPath)) {
    return bundledPath;
  }
  throw new Error(
    `file not found in workspace or bundled defaults: ${relativePath}`,
  );
}

/**
 * Load 3-tier `.factory.json` from `workspaceDir`, defaulting cleanly when absent.
 * @param {string} workspaceDir
 * @param {string} [configPath]
 * @param {{ readonly promoteStaleVerifiers?: boolean }} [options]
 */
export function loadWorkspaceConfig(
  workspaceDir,
  configPath = DEFAULT_CONFIG_PATH,
  options = {},
) {
  const fullPath = safeResolveWithin(workspaceDir, configPath);
  if (!existsSync(fullPath)) {
    return {
      config: DEFAULT_FACTORY_CONFIG,
      source: "defaults",
      promotions: [],
    };
  }
  const raw = readFileSync(fullPath, "utf8");
  /** @type {Readonly<{ stage: string; fromModel: string; fromTier: string; toModel: string; toTier: string; reason: string }>[]} */
  const promotions = [];
  const config = loadConfig(
    { [configPath]: raw },
    {
      configPath,
      ...(options.promoteStaleVerifiers === true
        ? {
            promoteStaleVerifiers: true,
            onVerifierPromotion: (promotion) => {
              promotions.push(promotion);
            },
          }
        : {}),
    },
  );
  return { config, source: configPath, promotions };
}

/**
 * Read and parse a JSON object payload file (or validate an inline payload object).
 * @param {string | undefined} payloadFile
 * @param {unknown} [inlinePayload]
 * @returns {Record<string, unknown>}
 */
export function readPayload(payloadFile, inlinePayload = undefined) {
  if (inlinePayload !== undefined) {
    if (
      inlinePayload === null ||
      typeof inlinePayload !== "object" ||
      Array.isArray(inlinePayload)
    ) {
      throw new Error("payload-file must contain a JSON object");
    }
    return /** @type {Record<string, unknown>} */ (inlinePayload);
  }
  if (!payloadFile) {
    throw new Error("payload-file is required for this subcommand");
  }
  const parsed = JSON.parse(readFileSync(payloadFile, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("payload-file must contain a JSON object");
  }
  return parsed;
}

/**
 * Read an optional JSON object payload from `inlinePayload` or `payloadFile`, defaulting to `{}`.
 * @param {string | undefined} payloadFile
 * @param {unknown} [inlinePayload]
 * @returns {Record<string, unknown>}
 */
export function readOptionalPayload(payloadFile, inlinePayload = undefined) {
  if (inlinePayload !== undefined) {
    return readPayload(undefined, inlinePayload);
  }
  return payloadFile ? readPayload(payloadFile) : {};
}

/**
 * Validate `custom-command` argv[0] when running under trusted-only mode (`allowWorkspaceOverride === false`):
 * must be an absolute path outside `workspaceDir` so an untrusted PR checkout cannot execute a workspace binary.
 * @param {readonly string[]} command
 * @param {string} workspaceDir
 */
export function assertTrustedCustomCommandBinary(command, workspaceDir) {
  const binary = command[0];
  if (
    typeof binary !== "string" ||
    binary.trim() === "" ||
    binary.includes("\0") ||
    !path.isAbsolute(binary)
  ) {
    throw new Error(
      `trusted-only custom-command argv[0] must be an absolute path outside workspace (got "${String(binary)}")`,
    );
  }
  const normalizedSegments = binary.replaceAll("\\", "/").split("/");
  if (normalizedSegments.includes("..")) {
    throw new Error(
      `trusted-only custom-command argv[0] must not contain '..' segments: ${binary}`,
    );
  }
  const baseWorkspace = existsSync(workspaceDir)
    ? realpathSync(path.resolve(workspaceDir))
    : path.resolve(workspaceDir);
  const resolvedBinary = existsSync(binary)
    ? realpathSync(path.resolve(binary))
    : path.resolve(binary);
  if (
    resolvedBinary === baseWorkspace ||
    resolvedBinary.startsWith(`${baseWorkspace}${path.sep}`)
  ) {
    throw new Error(
      `trusted-only custom-command argv[0] must lie outside workspace: ${binary}`,
    );
  }
}
