/**
 * Pure-JS grant resolver matching the lanes-token-broker contract (`grant.mjs:29-56`).
 * Throws `Rejection` (`error.name === "Rejection"`) with closed `code` values:
 * `undefined-lane | undefined-activity | slot-disabled | forbidden-by-lane`.
 */

import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_GRANTS_BY_EFFECT,
  loadConfig,
  validateGrantSpec,
} from "./schema.mjs";

/** @typedef {import("../types.js").BrokerGrant} BrokerGrant */
/** @typedef {import("../types.js").RejectionCode} RejectionCode */
/** @typedef {import("../types.js").ResolvedGrant} ResolvedGrant */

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

  const rawGrant =
    activityPolicy.grant ?? DEFAULT_GRANTS_BY_EFFECT[activityPolicy.effect];
  const grant = validateGrantSpec(
    rawGrant,
    `lanes.${lane}.activities.${activity}.grant`,
  );

  return Object.freeze({
    effect: activityPolicy.effect,
    grant,
  });
}
