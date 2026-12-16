/**
 * Thin CLI dispatcher for `.github/actions/run-automation-core/action.yml`.
 */

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeStepSummary } from "#automation-core";
import { DEFAULT_CONFIG_PATH } from "#automation-core/config";
import {
  ADAPTER_ASYNC_COMMANDS,
  ADAPTER_SYNC_COMMANDS,
} from "./commands/adapters.ts";
import {
  buildStepContext,
  type CommandExecutionContext,
  type CommandResult,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.ts";
import { CHECKS_COMMANDS } from "./commands/checks.ts";
import { CONFIG_COMMANDS } from "./commands/config.ts";
import { FINDINGS_COMMANDS } from "./commands/findings-proposals.ts";
import { HARNESS_PROBLEM_COMMANDS } from "./commands/harness-problems.ts";
import { INVESTIGATION_COMMANDS } from "./commands/investigation.ts";
import { MUTATION_EXEC_COMMANDS } from "./commands/mutation-exec.ts";
import { MUTATION_PLAN_COMMANDS } from "./commands/mutation-plan.ts";
import { MUTATION_TRIAGE_COMMANDS } from "./commands/mutation-triage.ts";
import { PR_DIFF_COMMANDS } from "./commands/pr-diff.ts";
import { PR_PIPELINE_COMMANDS } from "./commands/pr-pipeline.ts";
import {
  PR_VERDICT_ASYNC_COMMANDS,
  PR_VERDICT_COMMANDS,
} from "./commands/pr-verdicts.ts";
import { SCAN_ARCHITECTURE_COMMANDS } from "./commands/scan-architecture.ts";
import { SCAN_ARCHITECTURE_CONTEXT_COMMANDS } from "./commands/scan-architecture-context.ts";
import {
  BUNDLED_ROOT,
  loadWorkspaceConfig,
  resolvePromptOrSchemaFile,
  writeOutputs,
} from "./commands/shared.ts";
import { SIMPLIFY_COMMANDS } from "./commands/simplify-code.ts";
import {
  TELEMETRY_ASYNC_COMMANDS,
  TELEMETRY_SYNC_COMMANDS,
} from "./commands/telemetry.ts";
import { TELEMETRY_ANALYSIS_COMMANDS } from "./commands/telemetry-analysis.ts";
import { TIDY_COMMANDS } from "./commands/tidy-code.ts";
import { TRIAGE_COMMANDS } from "./commands/triage.ts";
import { UNBLOCK_COMMANDS } from "./commands/unblock.ts";
import { ADMISSION_COMMANDS } from "./commands/work-admission.ts";
import { WORK_SIMPLIFY_COMMANDS } from "./commands/work-simplify.ts";

export { loadWorkspaceConfig, resolvePromptOrSchemaFile };

const SYNC_COMMANDS = new Map<
  string,
  (ctx: CommandExecutionContext) => CommandResult
>([
  ...CONFIG_COMMANDS,
  ...PR_DIFF_COMMANDS,
  ...PR_VERDICT_COMMANDS,
  ...PR_PIPELINE_COMMANDS,
  ...UNBLOCK_COMMANDS,
  ...ADMISSION_COMMANDS,
  ...SIMPLIFY_COMMANDS,
  ...TIDY_COMMANDS,
  ...WORK_SIMPLIFY_COMMANDS,
  ...TRIAGE_COMMANDS,
  ...FINDINGS_COMMANDS,
  ...INVESTIGATION_COMMANDS,
  ...CHECKS_COMMANDS,
  ...HARNESS_PROBLEM_COMMANDS,
  ...SCAN_ARCHITECTURE_CONTEXT_COMMANDS,
  ...SCAN_ARCHITECTURE_COMMANDS,
  ...MUTATION_PLAN_COMMANDS,
  ...MUTATION_EXEC_COMMANDS,
  ...MUTATION_TRIAGE_COMMANDS,
  ...TELEMETRY_SYNC_COMMANDS,
  ...TELEMETRY_ANALYSIS_COMMANDS,
  ...ADAPTER_SYNC_COMMANDS,
]);

const ASYNC_COMMANDS = new Map<
  string,
  (ctx: CommandExecutionContext) => Promise<CommandResult>
>([
  ...TELEMETRY_ASYNC_COMMANDS,
  ...ADAPTER_ASYNC_COMMANDS,
  ...PR_VERDICT_ASYNC_COMMANDS,
]);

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
  const handler = SYNC_COMMANDS.get(ctx.command);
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
  const asyncHandler = ASYNC_COMMANDS.get(ctx.command);
  if (asyncHandler) {
    return asyncHandler(ctx);
  }
  return executeCommand(ctx);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const rawPayloadJson = process.env.AUTOMATION_PAYLOAD_JSON ?? "";
  const inlinePayload =
    rawPayloadJson.trim() !== ""
      ? (JSON.parse(rawPayloadJson) as unknown)
      : undefined;
  const result = await executeCommandAsync({
    command: process.env.AUTOMATION_COMMAND ?? "",
    workspaceDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.AUTOMATION_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    stage: process.env.AUTOMATION_STAGE || "",
    promptFile: process.env.AUTOMATION_PROMPT_FILE || "",
    jsonSchemaFile: process.env.AUTOMATION_JSON_SCHEMA_FILE || "",
    allowWorkspaceOverride:
      process.env.AUTOMATION_ALLOW_WORKSPACE_OVERRIDE !== "false",
    promoteStaleVerifiers:
      process.env.AUTOMATION_PROMOTE_STALE_VERIFIERS === "true",
    payloadFile: process.env.AUTOMATION_PAYLOAD_FILE || "",
    traceparent: process.env.AUTOMATION_TRACEPARENT || "",
    ...(inlinePayload !== undefined ? { payload: inlinePayload } : {}),
  });
  writeOutputs(result.outputs, process.env.GITHUB_OUTPUT);
  if (
    (process.env.AUTOMATION_WRITE_SUMMARY !== "false" ||
      result.alwaysSummarize) &&
    result.summaryMarkdown !== ""
  ) {
    writeStepSummary(result.summaryMarkdown, process.env.GITHUB_STEP_SUMMARY);
  }
}
