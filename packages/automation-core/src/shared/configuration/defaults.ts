import {
  DEFAULT_PR_PIPELINE_STAGE_ORDER,
  DEFAULT_STAGE_ROUTING,
} from "./defaults-routing.ts";
import type { ResolvedAutomationConfig } from "./types.ts";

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
    ratchets: {
      maxInlineRunLines: 25,
      maxInlineScriptLines: 15,
      maxParams: 5,
      bidiUnicode: "error",
      bidiUnicodeExclude: [],
      noDeepParentTraversal: "error",
      cantFailTests: "error",
      banEnvScripts: "error",
      maxIfOperators: 0,
      banIfFormatPacking: "error",
      maxWorkflowInputs: 0,
      maxWorkflowInputsByFile: {},
      maxActionInputs: 0,
      zeroWorkflowComments: "off",
      maxWorkflowLines: 0,
      requireJobTimeout: "off",
      requireShaPins: "off",
      requireShaPinsStrict: false,
      banLegacyGithubJs: "off",
      contextBudgetsKb: {
        promptMarkdown: 64,
        readmeMarkdown: 5,
      },
      contextBudgets: {},
    },
    customChecks: [],
  },
  execution: {
    catalogRef: "standards/components/model-routing/catalog.json",
    blockedCapabilityTiers: [],
    defaultHarness: "claude-code",
    harnesses: ["claude-code", "codex-cli", "gemini-cli"],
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
  investigation: {
    enabled: true,
    branchPrefix: "investigation/item-",
  },
  implementation: {
    inlineRefine: {
      enabled: true,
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
  extensions: {},
};
