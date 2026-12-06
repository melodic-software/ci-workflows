/**
 * Pure-JS 3-tier `.factory.json` loader and grant-shape validator export.
 * Zero filesystem, process, or network imports so the token broker can bundle it directly.
 */

import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  DEFAULT_TRUSTED_REVIEWER_BOTS,
} from "./config-defaults.mjs";
import {
  assertAllowedKeys,
  ConfigValidationError,
  expectRecord,
  parseChecks,
  parseReviewers,
  parseRouting,
  parseRunner,
  parseStages,
} from "./config-validators.mjs";
import {
  parseConveyor,
  parseDependabot,
  parseLanes,
  parseTelemetry,
  validateGrantSpec,
} from "./conveyor-and-lanes-parsers.mjs";
import { parsePipeline } from "./pipeline-and-simplify-parsers.mjs";

/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

export {
  ConfigValidationError,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  DEFAULT_TRUSTED_REVIEWER_BOTS,
  validateGrantSpec,
};

const ALLOWED_TOP_KEYS = new Set([
  "$schema",
  "schemaVersion",
  "runner",
  "checks",
  "stages",
  "routing",
  "pipeline",
  "lanes",
  "conveyor",
  "telemetry",
  "dependabot",
  "reviewers",
]);

/**
 * @param {Readonly<Record<string, string>> | ReadonlyMap<string, string>} files
 * @param {string} configPath
 * @returns {string | undefined}
 */
function readVirtualFile(files, configPath) {
  if (files instanceof Map) return files.get(configPath);
  if (files !== null && typeof files === "object") {
    const record = /** @type {Readonly<Record<string, string>>} */ (files);
    return Object.hasOwn(record, configPath) ? record[configPath] : undefined;
  }
  return undefined;
}

/**
 * Load and validate a 3-tier `.factory.json` from an in-memory file table.
 * @param {Readonly<Record<string, string>> | ReadonlyMap<string, string>} files
 * @param {{ readonly configPath?: string; readonly promoteStaleVerifiers?: boolean; readonly onVerifierPromotion?: (promotion: Readonly<{ stage: string; fromModel: string; fromTier: string; toModel: string; toTier: string; reason: string }>) => void }} [options]
 * @returns {ResolvedFactoryConfig}
 */
export function loadConfig(files, options = {}) {
  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  const rawText = readVirtualFile(files, configPath);
  if (typeof rawText !== "string") {
    throw new ConfigValidationError(
      `configuration file not found: ${configPath}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new ConfigValidationError(
      `${configPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const doc = expectRecord(parsed, configPath);
  assertAllowedKeys(doc, ALLOWED_TOP_KEYS, configPath);
  if (doc.schemaVersion !== 1) {
    throw new ConfigValidationError(`${configPath}.schemaVersion must be 1`);
  }
  const stages = parseStages(doc.stages);
  return Object.freeze({
    schemaVersion: 1,
    runner: parseRunner(doc.runner),
    checks: parseChecks(doc.checks),
    stages,
    routing: parseRouting(doc.routing, stages, options),
    pipeline: parsePipeline(doc.pipeline),
    lanes: parseLanes(doc.lanes),
    conveyor: parseConveyor(doc.conveyor),
    telemetry: parseTelemetry(doc.telemetry),
    dependabot: parseDependabot(doc.dependabot),
    reviewers: parseReviewers(doc.reviewers),
  });
}
