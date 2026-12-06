/**
 * Default 3-tier `.factory.json` configuration, lane policies, and effect-to-grant table.
 * Pure JS, zero FS/network imports.
 */

import {
  CONWIP_DEFAULTS,
  DEFAULT_FACTORY_CONFIG_PATH,
  DEFAULT_PR_PIPELINE_STAGE_ORDER,
} from "../../shared/constants.mjs";

/** @typedef {import("../../shared/types.js").BrokerGrant} BrokerGrant */
/** @typedef {import("../../shared/types.js").EffectKind} EffectKind */
/** @typedef {import("../../shared/types.js").LaneGrantPolicyConfig} LaneGrantPolicyConfig */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */

export const DEFAULT_CONFIG_PATH = DEFAULT_FACTORY_CONFIG_PATH;

/** @type {readonly string[]} */
export const DEFAULT_TRUSTED_REVIEWER_BOTS = Object.freeze([
  "claude",
  "chatgpt-codex-connector",
]);

/** @type {Readonly<Record<EffectKind, BrokerGrant>>} */
export const DEFAULT_GRANTS_BY_EFFECT = Object.freeze({
  read: Object.freeze({
    contents: "read",
    "pull-requests": "read",
    issues: "read",
  }),
  "mutate-issue": Object.freeze({
    contents: "read",
    "pull-requests": "read",
    issues: "write",
  }),
  "mutate-branch": Object.freeze({
    contents: "write",
    "pull-requests": "read",
    issues: "read",
  }),
  "publish-pr": Object.freeze({
    contents: "read",
    "pull-requests": "write",
    issues: "write",
  }),
  merge: Object.freeze({
    contents: "write",
    "pull-requests": "write",
    issues: "write",
  }),
});

/** @param {EffectKind[]} items @returns {readonly EffectKind[]} */
function effects(items) {
  return Object.freeze(items);
}

/** @type {Readonly<Record<string, LaneGrantPolicyConfig>>} */
export const DEFAULT_LANES = Object.freeze({
  "factory-checks": Object.freeze({
    enabled: true,
    allowedEffects: effects(["read"]),
    activities: Object.freeze({
      "run-checks": Object.freeze({ enabled: true, effect: "read" }),
    }),
  }),
  "factory-intake": Object.freeze({
    enabled: true,
    allowedEffects: effects(["read", "mutate-issue"]),
    activities: Object.freeze({
      triage: Object.freeze({ enabled: true, effect: "mutate-issue" }),
      "admit-conwip": Object.freeze({ enabled: true, effect: "mutate-issue" }),
    }),
  }),
  "factory-dossier": Object.freeze({
    enabled: true,
    allowedEffects: effects(["read", "mutate-issue", "mutate-branch"]),
    activities: Object.freeze({
      explore: Object.freeze({ enabled: true, effect: "mutate-branch" }),
      research: Object.freeze({ enabled: true, effect: "mutate-branch" }),
      prototype: Object.freeze({ enabled: true, effect: "mutate-branch" }),
    }),
  }),
  "factory-work": Object.freeze({
    enabled: true,
    allowedEffects: effects([
      "read",
      "mutate-issue",
      "mutate-branch",
      "publish-pr",
    ]),
    activities: Object.freeze({
      "resolve-issue": Object.freeze({
        enabled: true,
        effect: "mutate-branch",
      }),
      "open-pr": Object.freeze({ enabled: true, effect: "publish-pr" }),
      "pre-push-simplify": Object.freeze({ enabled: true, effect: "read" }),
    }),
  }),
  "factory-pr-pipeline": Object.freeze({
    enabled: true,
    allowedEffects: effects(["read", "mutate-issue", "mutate-branch", "merge"]),
    activities: Object.freeze({
      "code-review": Object.freeze({ enabled: true, effect: "read" }),
      "security-review": Object.freeze({ enabled: true, effect: "read" }),
      "merge-risk": Object.freeze({ enabled: true, effect: "read" }),
      "spec-verify": Object.freeze({ enabled: true, effect: "read" }),
      unblock: Object.freeze({ enabled: true, effect: "mutate-branch" }),
      merge: Object.freeze({ enabled: true, effect: "merge" }),
    }),
  }),
  "factory-pr-pipeline-unblock": Object.freeze({
    enabled: false,
    allowedEffects: effects(["mutate-branch"]),
    activities: Object.freeze({
      unblock: Object.freeze({ enabled: true, effect: "mutate-branch" }),
    }),
  }),
  "factory-pr-pipeline-merge": Object.freeze({
    enabled: false,
    allowedEffects: effects(["merge"]),
    activities: Object.freeze({
      merge: Object.freeze({ enabled: true, effect: "merge" }),
    }),
  }),
  "factory-sweep": Object.freeze({
    enabled: true,
    allowedEffects: effects([
      "read",
      "mutate-issue",
      "mutate-branch",
      "publish-pr",
    ]),
    activities: Object.freeze({
      simplify: Object.freeze({ enabled: true, effect: "mutate-branch" }),
      "open-pr": Object.freeze({ enabled: true, effect: "publish-pr" }),
      replenish: Object.freeze({ enabled: true, effect: "mutate-issue" }),
    }),
  }),
});

/** @type {ResolvedFactoryConfig} */
export const DEFAULT_FACTORY_CONFIG = Object.freeze({
  schemaVersion: 1,
  runner: Object.freeze({
    default: "ubuntu-24.04",
    privateMicroMint: "ubuntu-slim",
  }),
  checks: Object.freeze({
    languages: Object.freeze(["shell", "markdown", "yaml"]),
    tools: Object.freeze([]),
    ratchets: Object.freeze({
      maxInlineRunLines: 25,
      maxInlineScriptLines: 15,
      maxParams: 5,
      bidiUnicode: "error",
      noDeepParentTraversal: "error",
      cantFailTests: "error",
      mutationMinKillRatePct: 60,
      contextBudgetsKb: Object.freeze({
        "AGENTS.md": 8,
        prompts: 3,
        spokes: 5,
      }),
    }),
  }),
  stages: Object.freeze({
    checks: Object.freeze({ enabled: true }),
    intake: Object.freeze({ enabled: false }),
    dossier: Object.freeze({ enabled: false }),
    work: Object.freeze({ enabled: false }),
    "code-review": Object.freeze({ enabled: true }),
    "security-review": Object.freeze({ enabled: true }),
    "merge-risk": Object.freeze({ enabled: true }),
    "spec-verify": Object.freeze({ enabled: false }),
    unblock: Object.freeze({ enabled: false }),
    merge: Object.freeze({ enabled: false }),
    sweep: Object.freeze({ enabled: false }),
  }),
  routing: Object.freeze({
    defaultAdapter: "claude",
    stages: Object.freeze({}),
  }),
  pipeline: Object.freeze({
    executionMode: "parallel",
    stageOrder: DEFAULT_PR_PIPELINE_STAGE_ORDER,
  }),
  lanes: DEFAULT_LANES,
  conveyor: Object.freeze({
    conwip: Object.freeze({
      enabled: false,
      lowWater: CONWIP_DEFAULTS.LOW_WATER,
      highWater: CONWIP_DEFAULTS.HIGH_WATER,
      bypassLabels: Object.freeze([
        "main-red",
        "upstream-changelog",
        "changelog",
      ]),
      findingsBufferThreshold: 3,
      scopeMemoryPaths: Object.freeze([".out-of-scope/", "SCOPE.md"]),
    }),
    dossier: Object.freeze({
      enabled: false,
      branchPrefix: "dossier/issue-",
    }),
    postMergeSimplifyEvery: 15,
    simplify: Object.freeze({
      trigger: "post-merge-count",
      everyMerges: 15,
      intervalHours: 24,
    }),
  }),
  telemetry: Object.freeze({
    otel: true,
    stepSummary: true,
    sink: "jsonl-artifact",
  }),
  dependabot: Object.freeze({
    autoTierEnabled: true,
    reviewOnlyDependencies: Object.freeze([]),
    protectedPathPrefixes: Object.freeze([]),
  }),
  reviewers: Object.freeze({
    trustedBots: DEFAULT_TRUSTED_REVIEWER_BOTS,
  }),
});
