import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_CONFIG_PATH, loadConfig, normalizeStageKey } from "#automation-core/config";

const LANE = "ad-hoc-agent";
const STAGE = "ad-hoc";
const PUBLISHING_GRANTS = Object.freeze([
  { activity: "publish-branch", effect: "branch-push" },
  { activity: "open-pr", effect: "pull-request-write" },
]);

function isExplicitlyDisabled(value) {
  return typeof value === "boolean" && !value;
}

export function explicitlyEnablesStage(raw, stage) {
  let enabled = false;
  for (const stages of [raw.execution?.stageOverrides, raw.execution?.stages, raw.stages]) {
    for (const [name, entry] of Object.entries(stages ?? {})) {
      if (normalizeStageKey(name) === stage && entry?.enabled !== undefined) {
        enabled = typeof entry.enabled === "boolean" && entry.enabled;
      }
    }
  }
  return enabled;
}

function findMissingGrant(raw, config) {
  const stage = config.stages[STAGE];
  const grants = [config.capabilities[LANE], config.capabilities[STAGE]].filter(Boolean);
  const isLaneOff =
    (stage && (!stage.enabled || stage.mode === "off")) ||
    (!grants[0]?.enabled && !explicitlyEnablesStage(raw, STAGE)) ||
    grants.some((grant) => isExplicitlyDisabled(grant.enabled));
  if (isLaneOff) return PUBLISHING_GRANTS[0];
  return PUBLISHING_GRANTS.find(({ activity, effect }) => {
    const override = grants.map((grant) => grant.activities?.[activity]).find(Boolean);
    return (
      (override && (isExplicitlyDisabled(override.enabled) || override.effect !== effect)) ||
      grants.some((grant) => grant.allowedEffects && !grant.allowedEffects.includes(effect))
    );
  });
}

export async function checkPrAdmission({ params, context, workspace, countOpenPrs }) {
  if (!params.hasBroker) {
    return {
      skipReason: `broker-not-configured: mode "${context.mode}" requires a token broker. Fix: configure broker-url and broker-audience or use readonly. Not a fix: retrying with the same settings.`,
    };
  }

  const policy = path.join(workspace, DEFAULT_CONFIG_PATH);
  if (!lstatSync(policy, { throwIfNoEntry: false })?.isFile()) {
    return {
      skipReason: `push-policy-missing: the broker needs ${DEFAULT_CONFIG_PATH} on the default branch. Fix: use readonly or restore the policy file. Not a fix: overriding config-path.`,
    };
  }
  const raw = JSON.parse(readFileSync(policy, "utf8"));
  const config = loadConfig({ raw });
  const missing = findMissingGrant(raw, config);
  if (missing) {
    return {
      skipReason: `push-not-allowed: ${DEFAULT_CONFIG_PATH} does not authorize ${missing.effect} for ${LANE}/${missing.activity}. Fix: use readonly or ask the repository owner to review the grant. Not a fix: changing the broker URL.`,
    };
  }

  const { workAdmission } = config;
  const highWater = workAdmission.enabled ? workAdmission.highWater : Number.POSITIVE_INFINITY;
  const { repositoryCount, capabilityCount } = await countOpenPrs({
    apiUrl: params.apiUrl,
    token: params.token,
    repository: params.repository,
    capability: context.capability,
    limit: context.max_open_prs,
    highWater,
  });
  if (repositoryCount >= highWater) {
    return {
      skipReason: `repository-pr-limit-reached: open PRs reached workAdmission.highWater (${repositoryCount}/${highWater}). Fix: merge or close PRs until below the limit, or use readonly. Not a fix: raising max-open-prs.`,
    };
  }
  return { openPrCount: capabilityCount };
}
