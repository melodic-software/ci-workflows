/**
 * Pure-JS section parsers for `.factory.json` (`conveyor`, `telemetry`, `lanes`, `grant`).
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG, DEFAULT_LANES } from "./config-defaults.mjs";
import {
  assertAllowedKeys,
  ConfigValidationError,
  expectRecord,
} from "./config-validators.mjs";
import { parseSimplify } from "./pipeline-and-simplify-parsers.mjs";

/** @typedef {import("../../shared/types.js").BrokerGrant} BrokerGrant */
/** @typedef {import("../../shared/types.js").EffectKind} EffectKind */
/** @typedef {import("../../shared/types.js").LaneGrantPolicyConfig} LaneGrantPolicyConfig */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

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
export function parseConveyor(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.conveyor;
  const obj = expectRecord(raw, "conveyor");
  assertAllowedKeys(
    obj,
    new Set(["conwip", "dossier", "postMergeSimplifyEvery", "simplify"]),
    "conveyor",
  );
  const baseConwip = DEFAULT_FACTORY_CONFIG.conveyor.conwip;
  let conwip = baseConwip;
  if (obj.conwip !== undefined) {
    const rawConwip = expectRecord(obj.conwip, "conveyor.conwip");
    assertAllowedKeys(
      rawConwip,
      new Set([
        "enabled",
        "lowWater",
        "highWater",
        "bypassLabels",
        "findingsBufferThreshold",
        "scopeMemoryPaths",
      ]),
      "conveyor.conwip",
    );
    const enabled = rawConwip.enabled ?? baseConwip.enabled;
    if (typeof enabled !== "boolean") {
      throw new ConfigValidationError(
        "conveyor.conwip.enabled must be boolean",
      );
    }
    const lowWater = rawConwip.lowWater ?? baseConwip.lowWater;
    const highWater = rawConwip.highWater ?? baseConwip.highWater;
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
    if (
      rawConwip.bypassLabels !== undefined &&
      !Array.isArray(rawConwip.bypassLabels)
    ) {
      throw new ConfigValidationError(
        "conveyor.conwip.bypassLabels must be an array",
      );
    }
    const findingsBufferThreshold =
      rawConwip.findingsBufferThreshold ?? baseConwip.findingsBufferThreshold;
    if (
      !Number.isInteger(findingsBufferThreshold) ||
      /** @type {number} */ (findingsBufferThreshold) < 1
    ) {
      throw new ConfigValidationError(
        "conveyor.conwip.findingsBufferThreshold must be a positive integer",
      );
    }
    if (
      rawConwip.scopeMemoryPaths !== undefined &&
      (!Array.isArray(rawConwip.scopeMemoryPaths) ||
        rawConwip.scopeMemoryPaths.some(
          (entry) => typeof entry !== "string" || entry.trim() === "",
        ))
    ) {
      throw new ConfigValidationError(
        "conveyor.conwip.scopeMemoryPaths must be an array of non-empty strings",
      );
    }
    conwip = Object.freeze({
      enabled,
      lowWater: /** @type {number} */ (lowWater),
      highWater: /** @type {number} */ (highWater),
      bypassLabels:
        rawConwip.bypassLabels === undefined
          ? baseConwip.bypassLabels
          : Object.freeze(
              /** @type {string[]} */ ([...rawConwip.bypassLabels]),
            ),
      findingsBufferThreshold: /** @type {number} */ (findingsBufferThreshold),
      scopeMemoryPaths:
        rawConwip.scopeMemoryPaths === undefined
          ? baseConwip.scopeMemoryPaths
          : Object.freeze(
              /** @type {string[]} */ ([...rawConwip.scopeMemoryPaths]),
            ),
    });
  }
  const baseDossier = DEFAULT_FACTORY_CONFIG.conveyor.dossier;
  let dossier = baseDossier;
  if (obj.dossier !== undefined) {
    const rawDossier = expectRecord(obj.dossier, "conveyor.dossier");
    assertAllowedKeys(
      rawDossier,
      new Set(["enabled", "branchPrefix"]),
      "conveyor.dossier",
    );
    const enabled = rawDossier.enabled ?? baseDossier.enabled;
    const branchPrefix = rawDossier.branchPrefix ?? baseDossier.branchPrefix;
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
  const rawEvery =
    obj.postMergeSimplifyEvery ??
    DEFAULT_FACTORY_CONFIG.conveyor.postMergeSimplifyEvery;
  if (!Number.isInteger(rawEvery) || /** @type {number} */ (rawEvery) < 1) {
    throw new ConfigValidationError(
      "conveyor.postMergeSimplifyEvery must be a positive integer",
    );
  }
  const simplify = parseSimplify(
    obj.simplify,
    /** @type {number} */ (rawEvery),
  );
  const postMergeSimplifyEvery =
    obj.postMergeSimplifyEvery !== undefined
      ? /** @type {number} */ (rawEvery)
      : simplify.everyMerges;
  return Object.freeze({
    conwip,
    dossier,
    postMergeSimplifyEvery,
    simplify,
  });
}

/** @param {unknown} raw @returns {ResolvedFactoryConfig["telemetry"]} */
export function parseTelemetry(raw) {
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

/** @param {unknown} raw @returns {ResolvedFactoryConfig["dependabot"]} */
export function parseDependabot(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.dependabot;
  const obj = expectRecord(raw, "dependabot");
  assertAllowedKeys(
    obj,
    new Set([
      "autoTierEnabled",
      "reviewOnlyDependencies",
      "protectedPathPrefixes",
    ]),
    "dependabot",
  );
  const base = DEFAULT_FACTORY_CONFIG.dependabot;
  const autoTierEnabled = obj.autoTierEnabled ?? base.autoTierEnabled;
  if (typeof autoTierEnabled !== "boolean") {
    throw new ConfigValidationError(
      "dependabot.autoTierEnabled must be boolean",
    );
  }
  /**
   * @param {unknown} val
   * @param {string} field
   * @returns {readonly string[]}
   */
  const parseList = (val, field) => {
    if (val === undefined) return Object.freeze([]);
    if (
      !Array.isArray(val) ||
      val.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      throw new ConfigValidationError(
        `${field} must be an array of non-empty strings`,
      );
    }
    return Object.freeze(/** @type {string[]} */ ([...new Set(val)]));
  };
  return Object.freeze({
    autoTierEnabled,
    reviewOnlyDependencies: parseList(
      obj.reviewOnlyDependencies,
      "dependabot.reviewOnlyDependencies",
    ),
    protectedPathPrefixes: parseList(
      obj.protectedPathPrefixes,
      "dependabot.protectedPathPrefixes",
    ),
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
export function parseLanes(raw) {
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
    /** @type {Record<string, import("../../shared/types.js").LaneActivityPolicyConfig>} */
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
