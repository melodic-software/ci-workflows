/**
 * Batch execution helpers for collapsing multi-subcommand workflow steps into one Node process.
 */

import { readFileSync } from "node:fs";

import type { ProcessExecutor } from "#automation-core/types";

export interface BatchStepSpec {
  readonly id: string;
  readonly command: string;
  readonly configPath?: string | undefined;
  readonly stage?: string | undefined;
  readonly promptFile?: string | undefined;
  readonly jsonSchemaFile?: string | undefined;
  readonly allowWorkspaceOverride?: boolean | undefined;
  readonly promoteStaleVerifiers?: boolean | undefined;
  readonly payloadFile?: string | undefined;
  readonly useDefaultPayloadFile?: boolean | undefined;
  readonly payload?: unknown;
}

export interface ExecutedBatchStep {
  readonly id: string;
  readonly command: string;
  readonly outputs: Readonly<Record<string, string>>;
  readonly summaryMarkdown: string;
}

export interface CommandExecutionContext {
  readonly command: string;
  readonly workspaceDir: string;
  readonly bundledRoot: string;
  readonly configPath: string;
  readonly stage: string;
  readonly promptFile: string;
  readonly jsonSchemaFile: string;
  readonly allowWorkspaceOverride: boolean;
  readonly promoteStaleVerifiers: boolean;
  readonly warn?: ((message: string) => void) | undefined;
  readonly payloadFile: string;
  readonly payload?: unknown;
  readonly traceparent?: string | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId?: string | undefined;
  readonly runProcess?: ProcessExecutor | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly token?: string | undefined;
}

export interface CommandResult {
  readonly outputs: Readonly<Record<string, string>>;
  readonly summaryMarkdown: string;
  /** Write the summary even where the step turned summaries off. */
  readonly alwaysSummarize?: boolean;
}

export function readBatchSteps(
  payloadFile: string | undefined,
  inlinePayload: unknown = undefined,
): readonly BatchStepSpec[] {
  let raw: unknown = inlinePayload;
  if (raw === undefined) {
    if (!payloadFile) {
      throw new Error("batch command requires payload-file");
    }
    raw = JSON.parse(readFileSync(payloadFile, "utf8")) as unknown;
  }
  const steps = Array.isArray(raw)
    ? raw
    : raw !== null &&
        typeof raw === "object" &&
        "steps" in raw &&
        Array.isArray((raw as { readonly steps?: unknown }).steps)
      ? (raw as { readonly steps: unknown[] }).steps
      : null;
  if (!steps) {
    throw new Error(
      "batch payload must be a JSON array of steps or an object with a steps array",
    );
  }
  const seenIds = new Set<string>();
  for (const step of steps) {
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      throw new Error("each batch step must be a JSON object");
    }
    const rec = step as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const cmd = typeof rec.command === "string" ? rec.command.trim() : "";
    if (!id || !cmd) {
      throw new Error(
        "each batch step requires non-empty string 'id' and 'command'",
      );
    }
    if (cmd === "batch") {
      throw new Error("nested batch commands are not supported");
    }
    if (seenIds.has(id)) {
      throw new Error(`duplicate batch step id: ${id}`);
    }
    seenIds.add(id);
  }
  return steps as readonly BatchStepSpec[];
}

export function buildStepContext(
  base: CommandExecutionContext,
  step: BatchStepSpec,
): CommandExecutionContext {
  return {
    ...base,
    command: step.command,
    ...(typeof step.configPath === "string"
      ? { configPath: step.configPath }
      : {}),
    ...(typeof step.stage === "string" ? { stage: step.stage } : {}),
    ...(typeof step.promptFile === "string"
      ? { promptFile: step.promptFile }
      : {}),
    ...(typeof step.jsonSchemaFile === "string"
      ? { jsonSchemaFile: step.jsonSchemaFile }
      : {}),
    ...(typeof step.allowWorkspaceOverride === "boolean"
      ? {
          allowWorkspaceOverride:
            base.allowWorkspaceOverride && step.allowWorkspaceOverride,
        }
      : {}),
    ...(typeof step.promoteStaleVerifiers === "boolean"
      ? { promoteStaleVerifiers: step.promoteStaleVerifiers }
      : {}),
    payloadFile:
      typeof step.payloadFile === "string"
        ? step.payloadFile
        : step.useDefaultPayloadFile === true
          ? String(base.payloadFile ?? "")
          : "",
    ...(step.payload !== undefined
      ? { payload: step.payload }
      : { payload: undefined }),
  };
}

export function finalizeBatchResult(
  executed: readonly ExecutedBatchStep[],
): CommandResult {
  const mergedOutputs: Record<string, string> = {};
  const results: Record<
    string,
    {
      readonly command: string;
      readonly outputs: Readonly<Record<string, string>>;
      readonly summaryMarkdown: string;
    }
  > = {};
  const summaries: string[] = [];

  for (const item of executed) {
    results[item.id] = {
      command: item.command,
      outputs: item.outputs,
      summaryMarkdown: item.summaryMarkdown,
    };
    for (const [k, v] of Object.entries(item.outputs)) {
      if (k !== "result-json") {
        mergedOutputs[k] = v;
        mergedOutputs[`${item.id}-${k}`] = v;
      }
    }
    if (item.summaryMarkdown) {
      summaries.push(item.summaryMarkdown.trimEnd());
    }
  }

  return {
    outputs: {
      ...mergedOutputs,
      "result-json": JSON.stringify({ results }),
    },
    summaryMarkdown: summaries.length > 0 ? `${summaries.join("\n\n")}\n` : "",
  };
}
