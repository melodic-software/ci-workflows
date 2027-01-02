import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { neutralizeWorkflowCommands } from "#automation-core/agent-execution";
import { DEFAULT_CONFIG_PATH } from "#automation-core/config";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import { COMMAND_MODULE_SPECS } from "./command-modules.ts";
import {
  buildStepContext,
  type CommandExecutionContext,
  type CommandResult,
  type ExecutedBatchStep,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.ts";
import { BUNDLED_ROOT } from "./commands/shared.ts";

type CommandHandler = (ctx: CommandExecutionContext) => CommandResult | Promise<CommandResult>;
type CommandEntry = readonly [string, CommandHandler];

async function loadHandler(command: string): Promise<CommandHandler | undefined> {
  const spec = COMMAND_MODULE_SPECS[command];
  if (!spec) return undefined;
  const mod = (await import(spec.specifier)) as Record<string, readonly CommandEntry[]>;
  return mod[spec.exportName]?.find(([name]) => name === command)?.[1];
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
    payloadFile: "",
    ...params,
  };
}

export async function executeCommandAsync(params: CommandParams): Promise<CommandResult> {
  const ctx = buildContext(params);
  if (ctx.command === "batch") {
    const steps = readBatchSteps(ctx.payloadFile, ctx.payload);
    const separateStep = steps.find(({ command }) => {
      const spec = COMMAND_MODULE_SPECS[command];
      return spec?.runsAgent || spec?.needsPackages;
    });
    if (separateStep) {
      throw new Error(
        `batch cannot run ${separateStep.command}: give it a workflow step of its own`,
      );
    }
    const executed: ExecutedBatchStep[] = [];
    for (const step of steps) {
      const res = await executeCommandAsync(buildStepContext(ctx, step));
      executed.push({ id: step.id, command: step.command, ...res });
    }
    return finalizeBatchResult(executed);
  }
  const handler = await loadHandler(ctx.command);
  if (!handler) {
    throw new Error(`unknown run-automation-core command: ${ctx.command}`);
  }
  return handler(ctx);
}

const AUTOMATION_CORE_OPTION_SPECS = [
  { key: "config-path", envVar: "AUTOMATION_CONFIG_PATH", defaultValue: DEFAULT_CONFIG_PATH },
  { key: "stage", envVar: "AUTOMATION_STAGE", defaultValue: "" },
  { key: "prompt-file", envVar: "AUTOMATION_PROMPT_FILE", defaultValue: "" },
  { key: "json-schema-file", envVar: "AUTOMATION_JSON_SCHEMA_FILE", defaultValue: "" },
  {
    key: "allow-workspace-override",
    envVar: "AUTOMATION_ALLOW_WORKSPACE_OVERRIDE",
    defaultValue: "true",
  },
  { key: "payload-file", envVar: "AUTOMATION_PAYLOAD_FILE", defaultValue: "" },
  { key: "payload-json", envVar: "AUTOMATION_PAYLOAD_JSON", defaultValue: "" },
  { key: "write-summary", envVar: "AUTOMATION_WRITE_SUMMARY", defaultValue: "true" },
  { key: "traceparent", envVar: "AUTOMATION_TRACEPARENT", defaultValue: "" },
  { key: "entity-kind", envVar: "AUTOMATION_ENTITY_KIND", defaultValue: "" },
  { key: "entity-id", envVar: "AUTOMATION_ENTITY_ID", defaultValue: "" },
] as const;

export function resolveAutomationCoreEnv(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  return mergeActionOptions({ env: rawEnv, specs: AUTOMATION_CORE_OPTION_SPECS });
}

function parseInlinePayload(json = ""): { readonly payload?: unknown } {
  return json.trim() === "" ? {} : { payload: JSON.parse(json) as unknown };
}

export async function runFromEnvironment(): Promise<void> {
  const env = resolveAutomationCoreEnv(process.env);
  const result = await executeCommandAsync({
    command: env.AUTOMATION_COMMAND ?? "",
    workspaceDir: env.GITHUB_WORKSPACE || process.cwd(),
    configPath: env.AUTOMATION_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    stage: env.AUTOMATION_STAGE || "",
    promptFile: env.AUTOMATION_PROMPT_FILE || "",
    jsonSchemaFile: env.AUTOMATION_JSON_SCHEMA_FILE || "",
    allowWorkspaceOverride: env.AUTOMATION_ALLOW_WORKSPACE_OVERRIDE !== "false",
    payloadFile: env.AUTOMATION_PAYLOAD_FILE || "",
    traceparent: env.AUTOMATION_TRACEPARENT || "",
    entityKind: env.AUTOMATION_ENTITY_KIND || "",
    entityId: env.AUTOMATION_ENTITY_ID || "",
    ...parseInlinePayload(env.AUTOMATION_PAYLOAD_JSON),
  });
  writeGithubOutputs(result.outputs, env.GITHUB_OUTPUT);
  if (result.logText) process.stdout.write(`${neutralizeWorkflowCommands(result.logText)}\n`);
  if (
    (env.AUTOMATION_WRITE_SUMMARY !== "false" || result.alwaysSummarize) &&
    result.summaryMarkdown !== ""
  ) {
    await writeStepSummary(result.summaryMarkdown, env.GITHUB_STEP_SUMMARY);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runFromEnvironment();
}
