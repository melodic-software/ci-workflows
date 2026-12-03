/**
 * Pure-JS 3-tier `.factory.json` loader, lane-policy parser, and grant-shape validator.
 * Zero filesystem, process, or network imports so the token broker can bundle it directly.
 */

import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
  DEFAULT_LANES,
} from "./defaults.mjs";
import {
  assertAllowedKeys,
  ConfigValidationError,
  expectRecord,
  parseChecks,
  parseRouting,
  parseRunner,
  parseStages,
} from "./validators.mjs";

/** @typedef {import("../types.js").BrokerGrant} BrokerGrant */
/** @typedef {import("../types.js").EffectKind} EffectKind */
/** @typedef {import("../types.js").LaneGrantPolicyConfig} LaneGrantPolicyConfig */
/** @typedef {import("../types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

export {
  ConfigValidationError,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  DEFAULT_GRANTS_BY_EFFECT,
};

const ALLOWED_TOP_KEYS = new Set([
  "$schema",
  "schemaVersion",
  "runner",
  "checks",
  "stages",
  "routing",
  "lanes",
  "conveyor",
  "telemetry",
]);
const ALLOWED_EFFECTS = new Set([
  "read",
  "mutate-issue",
  "mutate-branch",
  "merge",
]);
const ALLOWED_LEVELS = new Set(["read", "write"]);
const ALLOWED_SINKS = new Set(["step-summary", "jsonl-artifact", "otlp-http"]);
const BRANCH_PREFIX_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,63}$/u;

/** @param {unknown} raw @returns {ResolvedFactoryConfig["conveyor"]} */
function parseConveyor(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.conveyor;
  const obj = expectRecord(raw, "conveyor");
  assertAllowedKeys(
    obj,
    new Set(["conwip", "dossier", "postMergeSimplifyEvery"]),
    "conveyor",
  );
  const baseConwip = DEFAULT_FACTORY_CONFIG.conveyor.conwip;
  let conwip = baseConwip;
  if (obj.conwip !== undefined) {
    const c = expectRecord(obj.conwip, "conveyor.conwip");
    assertAllowedKeys(
      c,
      new Set(["lowWater", "highWater", "bypassLabels"]),
      "conveyor.conwip",
    );
    const lowWater = c.lowWater ?? baseConwip.lowWater;
    const highWater = c.highWater ?? baseConwip.highWater;
    if (
      !Number.isInteger(lowWater) ||
      !Number.isInteger(highWater) ||
      /** @type {number} */ (lowWater) < 0 ||
      /** @type {number} */ (highWater) < 1 ||
      /** @type {number} */ (lowWater) > /** @type {number} */ (highWater)
    ) {
      throw new ConfigValidationError(
        "conveyor.conwip requires 0 <= lowWater <= highWater and highWater >= 1",
      );
    }
    if (c.bypassLabels !== undefined && !Array.isArray(c.bypassLabels)) {
      throw new ConfigValidationError(
        "conveyor.conwip.bypassLabels must be an array",
      );
    }
    conwip = Object.freeze({
      lowWater: /** @type {number} */ (lowWater),
      highWater: /** @type {number} */ (highWater),
      bypassLabels:
        c.bypassLabels === undefined
          ? baseConwip.bypassLabels
          : Object.freeze(/** @type {string[]} */ ([...c.bypassLabels])),
    });
  }
  const baseDossier = DEFAULT_FACTORY_CONFIG.conveyor.dossier;
  let dossier = baseDossier;
  if (obj.dossier !== undefined) {
    const d = expectRecord(obj.dossier, "conveyor.dossier");
    assertAllowedKeys(
      d,
      new Set(["enabled", "branchPrefix"]),
      "conveyor.dossier",
    );
    const enabled = d.enabled ?? baseDossier.enabled;
    const branchPrefix = d.branchPrefix ?? baseDossier.branchPrefix;
    if (typeof enabled !== "boolean") {
      throw new ConfigValidationError(
        "conveyor.dossier.enabled must be boolean",
      );
    }
    if (
      typeof branchPrefix !== "string" ||
      !BRANCH_PREFIX_PATTERN.test(branchPrefix)
    ) {
      throw new ConfigValidationError(
        "conveyor.dossier.branchPrefix is invalid",
      );
    }
    dossier = Object.freeze({ enabled, branchPrefix });
  }
  const postMergeSimplifyEvery =
    obj.postMergeSimplifyEvery ??
    DEFAULT_FACTORY_CONFIG.conveyor.postMergeSimplifyEvery;
  if (
    !Number.isInteger(postMergeSimplifyEvery) ||
    /** @type {number} */ (postMergeSimplifyEvery) < 1
  ) {
    throw new ConfigValidationError(
      "conveyor.postMergeSimplifyEvery must be a positive integer",
    );
  }
  return Object.freeze({
    conwip,
    dossier,
    postMergeSimplifyEvery: /** @type {number} */ (postMergeSimplifyEvery),
  });
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["telemetry"]} */
function parseTelemetry(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.telemetry;
  const obj = expectRecord(raw, "telemetry");
  assertAllowedKeys(obj, new Set(["otel", "stepSummary", "sink"]), "telemetry");
  const otel = obj.otel ?? DEFAULT_FACTORY_CONFIG.telemetry.otel;
  const stepSummary =
    obj.stepSummary ?? DEFAULT_FACTORY_CONFIG.telemetry.stepSummary;
  const sink = obj.sink ?? DEFAULT_FACTORY_CONFIG.telemetry.sink;
  if (typeof otel !== "boolean" || typeof stepSummary !== "boolean") {
    throw new ConfigValidationError(
      "telemetry.otel and telemetry.stepSummary must be booleans",
    );
  }
  if (typeof sink !== "string" || !ALLOWED_SINKS.has(sink)) {
    throw new ConfigValidationError("telemetry.sink is invalid");
  }
  return Object.freeze({
    otel,
    stepSummary,
    sink: /** @type {"step-summary" | "jsonl-artifact" | "otlp-http"} */ (sink),
  });
}

/** @param {unknown} raw @param {string} field @returns {BrokerGrant} */
export function validateGrantSpec(raw, field) {
  const obj = expectRecord(raw, field);
  assertAllowedKeys(
    obj,
    new Set([
      "contents",
      "pull-requests",
      "issues",
      "actions",
      "actions-variables",
    ]),
    field,
  );
  for (const req of ["contents", "pull-requests", "issues"]) {
    if (typeof obj[req] !== "string" || !ALLOWED_LEVELS.has(obj[req])) {
      throw new ConfigValidationError(
        `${field}.${req} must be "read" or "write"`,
      );
    }
  }
  /** @type {{ contents: "read" | "write"; "pull-requests": "read" | "write"; issues: "read" | "write"; actions?: "read"; "actions-variables"?: "write" }} */
  const grant = {
    contents: /** @type {"read" | "write"} */ (obj.contents),
    "pull-requests": /** @type {"read" | "write"} */ (obj["pull-requests"]),
    issues: /** @type {"read" | "write"} */ (obj.issues),
  };
  if (obj.actions !== undefined) {
    if (obj.actions !== "read") {
      throw new ConfigValidationError(`${field}.actions must be "read"`);
    }
    grant.actions = "read";
  }
  if (obj["actions-variables"] !== undefined) {
    if (obj["actions-variables"] !== "write") {
      throw new ConfigValidationError(
        `${field}["actions-variables"] must be "write"`,
      );
    }
    grant["actions-variables"] = "write";
  }
  return Object.freeze(grant);
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["lanes"]} */
function parseLanes(raw) {
  /** @type {Record<string, LaneGrantPolicyConfig>} */
  const merged = { ...DEFAULT_LANES };
  if (raw === undefined) return Object.freeze(merged);
  const obj = expectRecord(raw, "lanes");
  for (const [laneName, laneRaw] of Object.entries(obj)) {
    const lane = expectRecord(laneRaw, `lanes.${laneName}`);
    assertAllowedKeys(
      lane,
      new Set(["enabled", "allowedEffects", "activities"]),
      `lanes.${laneName}`,
    );
    const base = merged[laneName];
    if (lane.enabled !== undefined && typeof lane.enabled !== "boolean") {
      throw new ConfigValidationError(
        `lanes.${laneName}.enabled must be boolean`,
      );
    }
    let allowedEffects = base?.allowedEffects ?? Object.freeze(["read"]);
    if (lane.allowedEffects !== undefined) {
      if (
        !Array.isArray(lane.allowedEffects) ||
        lane.allowedEffects.length === 0
      ) {
        throw new ConfigValidationError(
          `lanes.${laneName}.allowedEffects must be a non-empty array`,
        );
      }
      for (const eff of lane.allowedEffects) {
        if (typeof eff !== "string" || !ALLOWED_EFFECTS.has(eff)) {
          throw new ConfigValidationError(
            `lanes.${laneName}.allowedEffects has invalid effect "${String(eff)}"`,
          );
        }
      }
      allowedEffects = Object.freeze(
        /** @type {EffectKind[]} */ ([...new Set(lane.allowedEffects)]),
      );
    }
    /** @type {Record<string, import("../types.js").LaneActivityPolicyConfig>} */
    const activities = { ...(base?.activities ?? {}) };
    if (lane.activities !== undefined) {
      const actMap = expectRecord(
        lane.activities,
        `lanes.${laneName}.activities`,
      );
      for (const [actName, actRaw] of Object.entries(actMap)) {
        const act = expectRecord(
          actRaw,
          `lanes.${laneName}.activities.${actName}`,
        );
        assertAllowedKeys(
          act,
          new Set(["enabled", "effect", "grant"]),
          `lanes.${laneName}.activities.${actName}`,
        );
        if (
          typeof act.effect !== "string" ||
          !ALLOWED_EFFECTS.has(act.effect)
        ) {
          throw new ConfigValidationError(
            `lanes.${laneName}.activities.${actName}.effect is invalid`,
          );
        }
        if (act.enabled !== undefined && typeof act.enabled !== "boolean") {
          throw new ConfigValidationError(
            `lanes.${laneName}.activities.${actName}.enabled must be boolean`,
          );
        }
        const parsedGrant =
          act.grant === undefined
            ? undefined
            : validateGrantSpec(
                act.grant,
                `lanes.${laneName}.activities.${actName}.grant`,
              );
        activities[actName] = Object.freeze(
          parsedGrant === undefined
            ? {
                enabled: act.enabled ?? true,
                effect: /** @type {EffectKind} */ (act.effect),
              }
            : {
                enabled: act.enabled ?? true,
                effect: /** @type {EffectKind} */ (act.effect),
                grant: parsedGrant,
              },
        );
      }
    }
    merged[laneName] = Object.freeze({
      enabled: lane.enabled ?? base?.enabled ?? true,
      allowedEffects,
      activities: Object.freeze(activities),
    });
  }
  return Object.freeze(merged);
}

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
 * @param {{ readonly configPath?: string }} [options]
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
  return Object.freeze({
    schemaVersion: 1,
    runner: parseRunner(doc.runner),
    checks: parseChecks(doc.checks),
    stages: parseStages(doc.stages),
    routing: parseRouting(doc.routing),
    lanes: parseLanes(doc.lanes),
    conveyor: parseConveyor(doc.conveyor),
    telemetry: parseTelemetry(doc.telemetry),
  });
}
