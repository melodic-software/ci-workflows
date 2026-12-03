/**
 * Pure-JS grant resolver matching the lanes-token-broker contract.
 * Throws `Rejection` (`error.name === "Rejection"`) with closed `code` values:
 * `undefined-lane | undefined-activity | slot-disabled | forbidden-by-lane`.
 */

import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_GRANTS_BY_EFFECT,
  loadConfig,
  validateGrantSpec,
} from "./config-loader.mjs";

/** @typedef {import("../../shared/types.js").BrokerGrant} BrokerGrant */
/** @typedef {import("../../shared/types.js").RejectionCode} RejectionCode */
/** @typedef {import("../../shared/types.js").ResolvedGrant} ResolvedGrant */

/** @type {Readonly<Record<string, string>>} */
const LANE_TO_STAGE = Object.freeze({
  "factory-checks": "checks",
  "factory-intake": "intake",
  "factory-dossier": "dossier",
  "factory-work": "work",
  "factory-sweep": "sweep",
});

/** @type {readonly ("contents" | "pull-requests" | "issues")[]} */
const CORE_SCOPES = Object.freeze(["contents", "pull-requests", "issues"]);

export class Rejection extends Error {
  /**
   * @param {RejectionCode} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "Rejection";
    /** @type {RejectionCode} */
    this.code = code;
  }
}

/**
 * Resolve the token grant for a `(lane, activity)` pair from an in-memory file table.
 * @param {Readonly<Record<string, string>> | ReadonlyMap<string, string>} files
 * @param {{ readonly lane: string; readonly activity: string; readonly configPath?: string }} request
 * @returns {ResolvedGrant}
 */
export function resolveGrant(files, request) {
  const { lane, activity, configPath = DEFAULT_CONFIG_PATH } = request;
  const config = loadConfig(files, { configPath });

  if (!Object.hasOwn(config.lanes, lane)) {
    throw new Rejection("undefined-lane", `lane "${lane}" is not defined`);
  }
  const lanePolicy = config.lanes[lane];
  if (!lanePolicy) {
    throw new Rejection("undefined-lane", `lane "${lane}" is not defined`);
  }
  if (lanePolicy.enabled === false) {
    throw new Rejection("slot-disabled", `lane "${lane}" is disabled`);
  }

  const mappedStage = Object.hasOwn(LANE_TO_STAGE, lane)
    ? LANE_TO_STAGE[lane]
    : undefined;
  if (
    mappedStage !== undefined &&
    Object.hasOwn(config.stages, mappedStage) &&
    config.stages[mappedStage]?.enabled === false
  ) {
    throw new Rejection(
      "slot-disabled",
      `stage "${mappedStage}" for lane "${lane}" is disabled in configuration`,
    );
  }

  const activities = lanePolicy.activities ?? {};
  if (!Object.hasOwn(activities, activity)) {
    throw new Rejection(
      "undefined-activity",
      `activity "${activity}" is not defined in lane "${lane}"`,
    );
  }
  const activityPolicy = activities[activity];
  if (!activityPolicy) {
    throw new Rejection(
      "undefined-activity",
      `activity "${activity}" is not defined in lane "${lane}"`,
    );
  }
  if (activityPolicy.enabled === false) {
    throw new Rejection(
      "slot-disabled",
      `activity "${activity}" in lane "${lane}" is disabled`,
    );
  }

  const stageToggle = Object.hasOwn(config.stages, activity)
    ? config.stages[activity]
    : undefined;
  if (stageToggle?.enabled === false) {
    throw new Rejection(
      "slot-disabled",
      `stage "${activity}" is disabled in configuration`,
    );
  }

  const allowedEffects = lanePolicy.allowedEffects ?? ["read"];
  if (!allowedEffects.includes(activityPolicy.effect)) {
    throw new Rejection(
      "forbidden-by-lane",
      `effect "${activityPolicy.effect}" is forbidden by lane "${lane}"`,
    );
  }

  const effectCeiling = DEFAULT_GRANTS_BY_EFFECT[activityPolicy.effect];
  const rawGrant = activityPolicy.grant ?? effectCeiling;
  const grant = validateGrantSpec(
    rawGrant,
    `lanes.${lane}.activities.${activity}.grant`,
  );

  for (const scope of CORE_SCOPES) {
    if (grant[scope] === "write" && effectCeiling[scope] !== "write") {
      throw new Rejection(
        "forbidden-by-lane",
        `grant scope "${scope}: write" exceeds effect "${activityPolicy.effect}" ceiling`,
      );
    }
  }
  if (
    activityPolicy.effect === "read" &&
    grant["actions-variables"] === "write"
  ) {
    throw new Rejection(
      "forbidden-by-lane",
      `grant scope "actions-variables: write" exceeds effect "read" ceiling`,
    );
  }

  return Object.freeze({
    effect: activityPolicy.effect,
    grant,
  });
}
