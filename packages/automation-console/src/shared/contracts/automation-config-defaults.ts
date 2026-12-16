/**
 * Default values for `ResolvedAutomationConfig` and per-stage routing profiles.
 * Zero Node builtins, zero I/O.
 */

import {
  DEFAULT_CONFIG_PATH,
  type ResolvedAutomationConfig,
  type StageExecutionConfig,
} from "./automation-config-types.ts";
import { DEFAULT_PR_PIPELINE_STAGE_ORDER } from "./domain-values.ts";

export const DEFAULT_STAGE_ROUTING: Readonly<
  Record<string, StageExecutionConfig>
> = Object.freeze<Readonly<Record<string, StageExecutionConfig>>>({
  "work-triage": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "low",
    maxTurns: 12,
    escalateOn: ["uncertain"],
  }),
  exploration: Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 25,
  }),
  research: Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 35,
  }),
  "work-implementation": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 50,
    escalateOn: ["findings"],
    prePushSimplify: true,
  }),
  "code-review": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 20,
    mode: "enforcing",
    escalateOn: ["findings"],
  }),
  "security-review": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "frontier" },
    effort: "high",
    maxTurns: 25,
    mode: "enforcing",
    escalateOn: ["findings"],
  }),
  "spec-verify": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    mode: "enforcing",
    skipPaths: ["docs/**", "**/*.md"],
    maxTurns: 20,
  }),
  "pull-request-unblocking": Object.freeze<StageExecutionConfig>({
    enabled: true,
    profile: { capabilityTier: "balanced" },
    effort: "medium",
    maxTurns: 30,
    escalateOn: ["findings"],
  }),
});

export const DEFAULT_AUTOMATION_CONFIG: ResolvedAutomationConfig =
  Object.freeze<ResolvedAutomationConfig>({
    schemaVersion: 1,
    policy: { path: DEFAULT_CONFIG_PATH },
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
    workTracking: { provider: "github-issues", statusField: "Status" },
    compute: {
      agentRunner: "ubuntu-24.04",
      controlRunner: "ubuntu-slim",
      tokenBrokerRunner: "ubuntu-slim",
      harnessRunners: {},
    },
    checks: {
      languages: ["typescript"],
      tools: ["biome", "ast-grep", "osv-scanner"],
      ratchets: {
        maxInlineRunLines: 25,
        maxInlineScriptLines: 25,
        maxParams: 5,
        bidiUnicode: "error",
        bidiUnicodeExclude: [],
        noDeepParentTraversal: "error",
        cantFailTests: "error",
        contextBudgetsKb: { promptMarkdown: 64, readmeMarkdown: 5 },
      },
    },
    execution: {
      catalogRef: "standards/components/model-routing/catalog.json",
      blockedCapabilityTiers: [],
      defaultHarness: "claude-code",
      harnesses: ["claude-code", "codex-cli", "gemini-cli"],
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
        escalateOn: ["findings"],
      },
      "security-review": {
        enabled: true,
        mode: "enforcing",
        escalateOn: ["findings"],
      },
      "spec-verify": {
        enabled: true,
        mode: "enforcing",
        skipPaths: ["docs/**", "**/*.md"],
      },
      "pull-request-unblocking": { enabled: true },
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
    investigation: { enabled: true, branchPrefix: "investigation/item-" },
    implementation: { inlineRefine: { enabled: true } },
    simplification: {
      cadence: { kind: "merge-count", threshold: 5 },
      trigger: "post-merge-count",
      everyMerges: 5,
      intervalHours: 24,
    },
    telemetry: { otel: true, stepSummary: true, sink: "step-summary" },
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
    extensions: {},
  });
