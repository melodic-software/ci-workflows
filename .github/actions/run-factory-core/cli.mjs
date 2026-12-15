/**
 * Thin CLI dispatcher for `.github/actions/run-factory-core/action.yml`.
 * Delegates all configuration, policy, soundness, and summary rendering to `@factory/core`
 * through declarative per-slice command modules.
 */

import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { DEFAULT_CONFIG_PATH, writeStepSummary } from "#factory-core";
import {
  ADAPTER_ASYNC_COMMANDS,
  ADAPTER_SYNC_COMMANDS,
} from "./commands/adapters.mjs";
import {
  buildStepContext,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.mjs";
import { CHECKS_COMMANDS } from "./commands/checks.mjs";
import { CONFIG_COMMANDS } from "./commands/config.mjs";
import { CONVEYOR_WIRING_COMMANDS } from "./commands/conveyor-wiring.mjs";
import { HARNESS_PROBLEM_COMMANDS } from "./commands/harness-problems.mjs";
import { INTAKE_AND_DOSSIER_COMMANDS } from "./commands/intake-and-dossier.mjs";
import { PR_DIFF_COMMANDS } from "./commands/pr-diff.mjs";
import { PR_PIPELINE_COMMANDS } from "./commands/pr-pipeline.mjs";
import {
  PR_VERDICT_ASYNC_COMMANDS,
  PR_VERDICT_COMMANDS,
} from "./commands/pr-verdicts.mjs";
import {
  BUNDLED_ROOT,
  loadWorkspaceConfig,
  resolvePromptOrSchemaFile,
  writeOutputs,
} from "./commands/shared.mjs";
import {
  TELEMETRY_ASYNC_COMMANDS,
  TELEMETRY_SYNC_COMMANDS,
} from "./commands/telemetry.mjs";
import { UNBLOCK_COMMANDS } from "./commands/unblock.mjs";
import { WORK_AND_SWEEP_COMMANDS } from "./commands/work-and-sweep.mjs";

export { loadWorkspaceConfig, resolvePromptOrSchemaFile };

/** @type {ReadonlyMap<string, (ctx: Record<string, any>) => { outputs: Record<string, string>; summaryMarkdown: string }>} */
const SYNC_COMMANDS = new Map([
  ...CONFIG_COMMANDS,
  ...PR_DIFF_COMMANDS,
  ...PR_VERDICT_COMMANDS,
  ...PR_PIPELINE_COMMANDS,
  ...UNBLOCK_COMMANDS,
  ...WORK_AND_SWEEP_COMMANDS,
  ...INTAKE_AND_DOSSIER_COMMANDS,
  ...CONVEYOR_WIRING_COMMANDS,
  ...CHECKS_COMMANDS,
  ...HARNESS_PROBLEM_COMMANDS,
  ...TELEMETRY_SYNC_COMMANDS,
  ...ADAPTER_SYNC_COMMANDS,
]);

/** @type {ReadonlyMap<string, (ctx: Record<string, any>) => Promise<{ outputs: Record<string, string>; summaryMarkdown: string }>>} */
const ASYNC_COMMANDS = new Map([
  ...TELEMETRY_ASYNC_COMMANDS,
  ...ADAPTER_ASYNC_COMMANDS,
  ...PR_VERDICT_ASYNC_COMMANDS,
]);

/**
 * Execute one synchronous `run-factory-core` subcommand and return outputs + optional summary.
 * @param {{
 *   readonly command: string;
 *   readonly workspaceDir: string;
 *   readonly bundledRoot?: string;
 *   readonly configPath?: string;
 *   readonly stage?: string;
 *   readonly promptFile?: string;
 *   readonly jsonSchemaFile?: string;
 *   readonly allowWorkspaceOverride?: boolean;
 *   readonly promoteStaleVerifiers?: boolean;
 *   readonly warn?: (message: string) => void;
 *   readonly payloadFile?: string;
 *   readonly payload?: unknown;
 * }} params
 */
export function executeCommand(params) {
  const ctx = {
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
    throw new Error(`unknown run-factory-core command: ${ctx.command}`);
  }
  return handler(ctx);
}

/**
 * Execute an async `run-factory-core` subcommand (`emit-telemetry`, `invoke-agent-adapter`,
 * `await-codex-fallback`, or `batch`) or delegate to `executeCommand`.
 * @param {Parameters<typeof executeCommand>[0] & {
 *   readonly runProcess?: import("#factory-core/types").ProcessRunner;
 *   readonly claudePreflight?: (binary: string) => { code: string; message: string } | undefined;
 *   readonly fetchImpl?: typeof fetch;
 *   readonly sleep?: (ms: number) => Promise<void>;
 *   readonly now?: () => number;
 *   readonly warn?: (message: string) => void;
 *   readonly token?: string;
 * }} params
 */
export async function executeCommandAsync(params) {
  const ctx = {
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
  const rawPayloadJson = process.env.FACTORY_PAYLOAD_JSON ?? "";
  const inlinePayload =
    rawPayloadJson.trim() !== "" ? JSON.parse(rawPayloadJson) : undefined;
  const result = await executeCommandAsync({
    command: process.env.FACTORY_COMMAND ?? "",
    workspaceDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.FACTORY_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    stage: process.env.FACTORY_STAGE || "",
    promptFile: process.env.FACTORY_PROMPT_FILE || "",
    jsonSchemaFile: process.env.FACTORY_JSON_SCHEMA_FILE || "",
    allowWorkspaceOverride:
      process.env.FACTORY_ALLOW_WORKSPACE_OVERRIDE !== "false",
    promoteStaleVerifiers:
      process.env.FACTORY_PROMOTE_STALE_VERIFIERS === "true",
    payloadFile: process.env.FACTORY_PAYLOAD_FILE || "",
    ...(inlinePayload !== undefined ? { payload: inlinePayload } : {}),
  });
  writeOutputs(result.outputs, process.env.GITHUB_OUTPUT);
  if (
    process.env.FACTORY_WRITE_SUMMARY !== "false" &&
    result.summaryMarkdown !== ""
  ) {
    writeStepSummary(result.summaryMarkdown, process.env.GITHUB_STEP_SUMMARY);
  }
}
