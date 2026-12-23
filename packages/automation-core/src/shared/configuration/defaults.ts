import policyRatchetDefaults from "../../capabilities/repository-checks/standards/components/policy-ratchets/policy.json" with {
  type: "json",
};
import {
  DEFAULT_PR_PIPELINE_STAGE_ORDER,
  DEFAULT_STAGE_ROUTING,
} from "./defaults-routing.ts";
import { DEFAULT_POLICY_CASCADE_CONFIG } from "./policy-cascade-parsers.ts";
import type { ResolvedAutomationConfig } from "./types.ts";

const {
  $schema: _schema,
  schemaVersion: _schemaVersion,
  mode: _mode,
  ...shippedRatchets
} = policyRatchetDefaults;
type RatchetDefaults = Required<
  Omit<ResolvedAutomationConfig["checks"]["ratchets"], "mode">
>;
export const DEFAULT_RATCHETS_FROM_POLICY = Object.freeze(
  shippedRatchets satisfies Record<keyof RatchetDefaults, unknown>,
) as Readonly<RatchetDefaults>;

export const DEFAULT_CONFIG_PATH = "automation.json";
export const CONFIG_DISCOVERY_PATHS: readonly string[] = [
  "automation.json",
  ".github/automation.json",
];

export { DEFAULT_PR_PIPELINE_STAGE_ORDER, DEFAULT_STAGE_ROUTING };

export const DEFAULT_AUTOMATION_CONFIG: ResolvedAutomationConfig = {
  schemaVersion: 1,
  policy: {
    path: DEFAULT_CONFIG_PATH,
  },
  secrets: {
    provider: "env",
    credentialModes: {
      anthropic: "oauth-secret",
      openai: "metered-api-key",
      google: "metered-api-key",
    },
    envMapping: {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GEMINI_API_KEY",
    },
  },
  workTracking: {
    provider: "github-issues",
    statusField: "Status",
  },
  compute: {
    agentRunner: "ubuntu-24.04",
    controlRunner: "ubuntu-slim",
    tokenBrokerRunner: "ubuntu-slim",
    harnessRunners: {},
  },
  checks: {
    languages: ["typescript"],
    tools: ["biome", "ast-grep", "osv-scanner"],
    ratchets: DEFAULT_RATCHETS_FROM_POLICY,
    customChecks: [],
  },
  execution: {
    catalogRef: "standards/components/model-routing/levels.json",
    blockedCapabilityTiers: [],
    defaultHarness: "claude-code",
    harnesses: ["claude-code"],
    mcpServers: [],
    stages: DEFAULT_STAGE_ROUTING,
    promptOverrides: {},
  },
  stages: {
    "work-triage": { enabled: true },
    exploration: { enabled: true },
    research: { enabled: true },
    "work-implementation": { enabled: true },
    "code-review": {
      enabled: true,
      mode: "enforcing",
    },
    "security-review": {
      enabled: true,
      mode: "enforcing",
    },
    "spec-verify": {
      enabled: false,
      mode: "enforcing",
      skipPaths: ["docs/**", "**/*.md"],
    },
    "pull-request-unblocking": { enabled: true },
    "telemetry-analysis": { enabled: true },
  },
  pipeline: {
    executionMode: "parallel",
    stageOrder: DEFAULT_PR_PIPELINE_STAGE_ORDER,
  },
  capabilities: {},
  workAdmission: {
    enabled: true,
    lowWater: 1,
    highWater: 3,
    bypassTags: ["urgent-fix"],
    scopeMemoryPaths: [],
  },
  investigation: {
    enabled: true,
    branchPrefix: "investigation/item-",
  },
  implementation: {
    inlineRefine: {
      enabled: false,
    },
  },
  simplification: {
    cadence: {
      kind: "merge-count",
      threshold: 5,
    },
    trigger: "post-merge-count",
    everyMerges: 5,
    intervalHours: 24,
  },
  telemetry: {
    otel: true,
    stepSummary: true,
    sink: "step-summary",
  },
  dependabot: {
    autoTierEnabled: true,
    reviewOnlyDependencies: [],
    protectedPathPrefixes: [".github/workflows/", "schemas/"],
  },
  reviewers: {
    trustedBots: [
      "github-actions[bot]",
      "dependabot[bot]",
      "chatgpt-codex-connector[bot]",
    ],
  },
  policyCascade: DEFAULT_POLICY_CASCADE_CONFIG,
  extensions: {},
};
