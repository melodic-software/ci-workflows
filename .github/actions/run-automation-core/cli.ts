/**
 * Thin CLI dispatcher for `.github/actions/run-automation-core/action.yml`.
 */

import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { DEFAULT_CONFIG_PATH } from "#automation-core/config";
import { writeStepSummary } from "#automation-core/runtime";
import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import {
  buildStepContext,
  type CommandExecutionContext,
  type CommandResult,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.ts";
import {
  BUNDLED_ROOT,
  loadWorkspaceConfig,
  resolvePromptOrSchemaFile,
  writeOutputs,
} from "./commands/shared.ts";

export { loadWorkspaceConfig, resolvePromptOrSchemaFile };

type SyncCommandHandler = (ctx: CommandExecutionContext) => CommandResult;
type AsyncCommandHandler = (
  ctx: CommandExecutionContext,
) => Promise<CommandResult>;
type CommandEntry = readonly [string, SyncCommandHandler | AsyncCommandHandler];

interface LazyModuleSpec {
  readonly specifier: string;
  readonly exportName: string;
}

function buildModuleIndex(
  groups: readonly (readonly [string, string, readonly string[]])[],
): Readonly<Record<string, LazyModuleSpec>> {
  const index: Record<string, LazyModuleSpec> = {};
  for (const [specifier, exportName, commands] of groups) {
    const spec = Object.freeze({ specifier, exportName });
    for (const command of commands) {
      index[command] = spec;
    }
  }
  return Object.freeze(index);
}

const SYNC_MODULE_SPECS = buildModuleIndex([
  [
    "./commands/config.ts",
    "CONFIG_COMMANDS",
    ["resolve-config", "resolve-prompt", "plan-stage-dag"],
  ],
  [
    "./commands/pr-diff.ts",
    "PR_DIFF_COMMANDS",
    ["select-diff-paths", "partition-pr-diff"],
  ],
  [
    "./commands/pr-verdicts.ts",
    "PR_VERDICT_COMMANDS",
    [
      "score-merge-risk",
      "detect-open-pr-overlap",
      "render-verdict-comment",
      "reduce-pr-verdicts",
    ],
  ],
  [
    "./commands/pr-pipeline.ts",
    "PR_PIPELINE_COMMANDS",
    ["evaluate-auto-merge", "classify-dependabot-tier"],
  ],
  [
    "./commands/unblock.ts",
    "UNBLOCK_COMMANDS",
    ["evaluate-unblock", "render-unblock-comment", "validate-resolved-threads"],
  ],
  ["./commands/work-admission.ts", "ADMISSION_COMMANDS", ["admit-work-items"]],
  ["./commands/simplify-code.ts", "SIMPLIFY_COMMANDS", ["simplify-code"]],
  ["./commands/tidy-code.ts", "TIDY_COMMANDS", ["tidy-code"]],
  [
    "./commands/work-simplify.ts",
    "WORK_SIMPLIFY_COMMANDS",
    [
      "allocate-wip-slots",
      "triage-bot-threads",
      "evaluate-simplify-cadence",
      "resolve-pr-template",
      "normalize-pr-body",
    ],
  ],
  [
    "./commands/triage.ts",
    "TRIAGE_COMMANDS",
    [
      "evaluate-work-triage-admission",
      "evaluate-work-triage-dedup",
      "render-triage-comment",
      "preclassify-work-triage",
      "evaluate-triage-investigation-chain",
      "build-triage-investigation-handoff",
    ],
  ],
  [
    "./commands/findings-proposals.ts",
    "FINDINGS_COMMANDS",
    [
      "evaluate-work-admission",
      "aggregate-findings",
      "render-findings-proposals",
    ],
  ],
  [
    "./commands/investigation.ts",
    "INVESTIGATION_COMMANDS",
    [
      "evaluate-existing-fix-precheck",
      "plan-exploration-scope",
      "plan-investigation-phases",
      "render-exploration-comment",
      "render-investigation-comment",
      "plan-investigation-compensation",
    ],
  ],
  [
    "./commands/checks.ts",
    "CHECKS_COMMANDS",
    ["render-summary", "evaluate-checks"],
  ],
  [
    "./commands/harness-problems.ts",
    "HARNESS_PROBLEM_COMMANDS",
    ["report-harness-problems"],
  ],
  [
    "./commands/scan-architecture-context.ts",
    "SCAN_ARCHITECTURE_CONTEXT_COMMANDS",
    ["prepare-architecture-context"],
  ],
  [
    "./commands/scan-architecture.ts",
    "SCAN_ARCHITECTURE_COMMANDS",
    ["filter-architecture-disclosures"],
  ],
  [
    "./commands/mutation-plan.ts",
    "MUTATION_PLAN_COMMANDS",
    ["resolve-mutation-config", "build-mutation-partitions"],
  ],
  [
    "./commands/mutation-exec.ts",
    "MUTATION_EXEC_COMMANDS",
    ["execute-mutation-partition"],
  ],
  [
    "./commands/mutation-triage.ts",
    "MUTATION_TRIAGE_COMMANDS",
    ["prepare-survivor-triage", "merge-verify-classify-mutations"],
  ],
  [
    "./commands/telemetry.ts",
    "TELEMETRY_SYNC_COMMANDS",
    ["derive-trace-context"],
  ],
  [
    "./commands/telemetry-analysis.ts",
    "TELEMETRY_ANALYSIS_COMMANDS",
    ["analyze-telemetry"],
  ],
  ["./commands/adapters.ts", "ADAPTER_SYNC_COMMANDS", ["resolve-adapter"]],
]);

const ASYNC_MODULE_SPECS = buildModuleIndex([
  ["./commands/telemetry.ts", "TELEMETRY_ASYNC_COMMANDS", ["emit-telemetry"]],
  [
    "./commands/adapters.ts",
    "ADAPTER_ASYNC_COMMANDS",
    ["invoke-agent-adapter"],
  ],
  [
    "./commands/pr-verdicts.ts",
    "PR_VERDICT_ASYNC_COMMANDS",
    ["await-codex-fallback"],
  ],
]);

const syncCommandsCache = new Map<string, SyncCommandHandler>();
const asyncCommandsCache = new Map<string, AsyncCommandHandler>();
const localRequire = createRequire(import.meta.url);

function loadSyncHandler(command: string): SyncCommandHandler | undefined {
  const cached = syncCommandsCache.get(command);
  if (cached) return cached;
  const spec = SYNC_MODULE_SPECS[command];
  if (!spec) return undefined;
  const mod = localRequire(spec.specifier) as Record<
    string,
    readonly CommandEntry[]
  >;
  const entries = mod[spec.exportName] ?? [];
  for (const [name, fn] of entries) {
    syncCommandsCache.set(name, fn as SyncCommandHandler);
  }
  return syncCommandsCache.get(command);
}

async function loadAsyncHandler(
  command: string,
): Promise<AsyncCommandHandler | undefined> {
  const cached = asyncCommandsCache.get(command);
  if (cached) return cached;
  const spec = ASYNC_MODULE_SPECS[command];
  if (!spec) return undefined;
  const mod = (await import(spec.specifier)) as Record<
    string,
    readonly CommandEntry[]
  >;
  const entries = mod[spec.exportName] ?? [];
  for (const [name, fn] of entries) {
    asyncCommandsCache.set(name, fn as AsyncCommandHandler);
  }
  return asyncCommandsCache.get(command);
}

async function loadSyncHandlerAsync(
  command: string,
): Promise<SyncCommandHandler | undefined> {
  const cached = syncCommandsCache.get(command);
  if (cached) return cached;
  const spec = SYNC_MODULE_SPECS[command];
  if (!spec) return undefined;
  const mod = (await import(spec.specifier)) as Record<
    string,
    readonly CommandEntry[]
  >;
  const entries = mod[spec.exportName] ?? [];
  for (const [name, fn] of entries) {
    syncCommandsCache.set(name, fn as SyncCommandHandler);
  }
  return syncCommandsCache.get(command);
}

export type CommandParams = Partial<CommandExecutionContext> & {
  readonly command: string;
  readonly workspaceDir: string;
};

function buildContext(params: CommandParams): CommandExecutionContext {
  return {
    bundledRoot: BUNDLED_ROOT,
    configPath: DEFAULT_CONFIG_PATH,
    stage: "",
    promptFile: "",
    jsonSchemaFile: "",
    allowWorkspaceOverride: true,
    promoteStaleVerifiers: false,
    payloadFile: "",
    ...params,
  };
}

export function executeCommand(params: CommandParams): CommandResult {
  const ctx = buildContext(params);
  if (ctx.command === "batch") {
    const steps = readBatchSteps(ctx.payloadFile, ctx.payload);
    const executed = steps.map((step) => {
      const res = executeCommand(buildStepContext(ctx, step));
      return { id: step.id, command: step.command, ...res };
    });
    return finalizeBatchResult(executed);
  }
  const handler = loadSyncHandler(ctx.command);
  if (!handler) {
    throw new Error(`unknown run-automation-core command: ${ctx.command}`);
  }
  return handler(ctx);
}

export async function executeCommandAsync(
  params: CommandParams,
): Promise<CommandResult> {
  const ctx = buildContext(params);
  if (ctx.command === "batch") {
    const steps = readBatchSteps(ctx.payloadFile, ctx.payload);
    const executed = [];
    for (const step of steps) {
      const res = await executeCommandAsync(buildStepContext(ctx, step));
      executed.push({ id: step.id, command: step.command, ...res });
    }
    return finalizeBatchResult(executed);
  }
  const asyncHandler = await loadAsyncHandler(ctx.command);
  if (asyncHandler) {
    return asyncHandler(ctx);
  }
  const syncHandler = await loadSyncHandlerAsync(ctx.command);
  if (!syncHandler) {
    throw new Error(`unknown run-automation-core command: ${ctx.command}`);
  }
  return syncHandler(ctx);
}

const AUTOMATION_CORE_OPTION_SPECS = [
  {
    key: "config-path",
    envVar: "AUTOMATION_CONFIG_PATH",
    defaultValue: DEFAULT_CONFIG_PATH,
  },
  { key: "stage", envVar: "AUTOMATION_STAGE", defaultValue: "" },
  { key: "prompt-file", envVar: "AUTOMATION_PROMPT_FILE", defaultValue: "" },
  {
    key: "json-schema-file",
    envVar: "AUTOMATION_JSON_SCHEMA_FILE",
    defaultValue: "",
  },
  {
    key: "allow-workspace-override",
    envVar: "AUTOMATION_ALLOW_WORKSPACE_OVERRIDE",
    defaultValue: "true",
  },
  {
    key: "promote-stale-verifiers",
    envVar: "AUTOMATION_PROMOTE_STALE_VERIFIERS",
    defaultValue: "false",
  },
  { key: "payload-file", envVar: "AUTOMATION_PAYLOAD_FILE", defaultValue: "" },
  { key: "payload-json", envVar: "AUTOMATION_PAYLOAD_JSON", defaultValue: "" },
  {
    key: "write-summary",
    envVar: "AUTOMATION_WRITE_SUMMARY",
    defaultValue: "true",
  },
  { key: "traceparent", envVar: "AUTOMATION_TRACEPARENT", defaultValue: "" },
  { key: "entity-kind", envVar: "AUTOMATION_ENTITY_KIND", defaultValue: "" },
  { key: "entity-id", envVar: "AUTOMATION_ENTITY_ID", defaultValue: "" },
] as const;

export function resolveAutomationCoreEnv(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  return mergeActionOptions({
    env: rawEnv,
    specs: AUTOMATION_CORE_OPTION_SPECS,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const env = resolveAutomationCoreEnv(process.env);
  if (env.AUTOMATION_ENTITY_KIND) {
    process.env.AUTOMATION_ENTITY_KIND = env.AUTOMATION_ENTITY_KIND;
  }
  if (env.AUTOMATION_ENTITY_ID) {
    process.env.AUTOMATION_ENTITY_ID = env.AUTOMATION_ENTITY_ID;
  }
  const rawPayloadJson = env.AUTOMATION_PAYLOAD_JSON ?? "";
  const inlinePayload =
    rawPayloadJson.trim() !== ""
      ? (JSON.parse(rawPayloadJson) as unknown)
      : undefined;
  const result = await executeCommandAsync({
    command: env.AUTOMATION_COMMAND ?? "",
    workspaceDir: env.GITHUB_WORKSPACE || process.cwd(),
    configPath: env.AUTOMATION_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    stage: env.AUTOMATION_STAGE || "",
    promptFile: env.AUTOMATION_PROMPT_FILE || "",
    jsonSchemaFile: env.AUTOMATION_JSON_SCHEMA_FILE || "",
    allowWorkspaceOverride: env.AUTOMATION_ALLOW_WORKSPACE_OVERRIDE !== "false",
    promoteStaleVerifiers: env.AUTOMATION_PROMOTE_STALE_VERIFIERS === "true",
    payloadFile: env.AUTOMATION_PAYLOAD_FILE || "",
    traceparent: env.AUTOMATION_TRACEPARENT || "",
    entityKind: env.AUTOMATION_ENTITY_KIND || "",
    entityId: env.AUTOMATION_ENTITY_ID || "",
    ...(inlinePayload !== undefined ? { payload: inlinePayload } : {}),
  });
  writeOutputs(result.outputs, env.GITHUB_OUTPUT);
  if (
    (env.AUTOMATION_WRITE_SUMMARY !== "false" || result.alwaysSummarize) &&
    result.summaryMarkdown !== ""
  ) {
    writeStepSummary(result.summaryMarkdown, env.GITHUB_STEP_SUMMARY);
  }
}
