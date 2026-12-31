import { INVESTIGATION_ACTIVITIES, INVESTIGATION_SOURCES } from "#shared/kernel/index.ts";

import { toolsForLanguages } from "./agent-tools.ts";
import { DEFAULT_PR_PIPELINE_STAGE_ORDER, DEFAULT_STAGE_ROUTING } from "./defaults-routing.ts";
import { DEFAULT_STAGE_INCREMENTAL_CONFIG } from "./extension-stage-parsers.ts";
import { DEFAULT_POLICY_CASCADE_CONFIG } from "./policy-cascade-parsers.ts";
import type { ResolvedAutomationConfig } from "./types.ts";

export const DEFAULT_CONFIG_PATH = "automation.json";
export const CONFIG_DISCOVERY_PATHS: readonly string[] = [
  "automation.json",
  ".github/automation.json",
];

export { DEFAULT_PR_PIPELINE_STAGE_ORDER, DEFAULT_STAGE_ROUTING };

export const DEFAULT_AUTOMATION_CONFIG: ResolvedAutomationConfig = {
  schemaVersion: 1,
  policy: { path: DEFAULT_CONFIG_PATH },
  secrets: {
    provider: "env",
    credentialModes: { anthropic: "oauth-secret" },
    envMapping: { anthropic: "ANTHROPIC_API_KEY" },
  },
  workTracking: { provider: "github-issues", statusField: "Work status" },
  compute: {
    agentRunner: "ubuntu-24.04",
    controlRunner: "ubuntu-slim",
    tokenBrokerRunner: "ubuntu-slim",
    harnessRunners: {},
  },
  setup: { installPlaywright: true },
  checks: {
    languages: ["typescript"],
    tools: toolsForLanguages(["typescript"]),
    customChecks: [],
  },
  execution: {
    defaultHarness: "claude-code",
    harnesses: ["claude-code"],
    mcpServers: [],
    stages: DEFAULT_STAGE_ROUTING,
  },
  stages: {
    "work-triage": { enabled: true },
    exploration: { enabled: true },
    research: { enabled: true },
    "work-implementation": { enabled: true },
    "code-review": {
      enabled: true,
      mode: "enforcing",
      incremental: DEFAULT_STAGE_INCREMENTAL_CONFIG,
    },
    "security-review": {
      enabled: true,
      mode: "enforcing",
      incremental: DEFAULT_STAGE_INCREMENTAL_CONFIG,
    },
    "merge-risk": { enabled: true, mode: "tiered", escalateOn: ["security-path", "billing"] },
    "spec-verify": { enabled: false, mode: "advisory", skipPaths: ["docs/**", "**/*.md"] },
    "pull-request-unblocking": { enabled: true },
    "telemetry-analysis": { enabled: true },
  },
  pipeline: { executionMode: "parallel", stageOrder: DEFAULT_PR_PIPELINE_STAGE_ORDER },
  capabilities: {},
  workAdmission: { enabled: true, lowWater: 1, highWater: 3, bypassTags: [], scopeMemoryPaths: [] },
  investigation: {
    enabled: true,
    branchPrefix: "investigation/item-",
    activities: INVESTIGATION_ACTIVITIES,
    sources: INVESTIGATION_SOURCES,
  },
  discovery: { crossRepoRead: false },
  implementation: { inlineRefine: { enabled: false } },
  simplification: {
    cadence: { kind: "merge-count", threshold: 5 },
    trigger: "post-merge-count",
    everyMerges: 5,
    intervalHours: 24,
  },
  telemetry: {
    otel: true,
    stepSummary: true,
    sink: "jsonl-artifact",
    harnessProblemIssues: { enabled: false, threshold: 2, windowDays: 7 },
  },
  dependabot: {
    autoTierEnabled: true,
    reviewOnlyDependencies: [],
    protectedPathPrefixes: [".github/workflows/", "schemas/"],
  },
  reviewers: {
    trustedBots: ["github-actions[bot]", "dependabot[bot]", "chatgpt-codex-connector[bot]"],
  },
  policyCascade: DEFAULT_POLICY_CASCADE_CONFIG,
  extensions: {},
};
