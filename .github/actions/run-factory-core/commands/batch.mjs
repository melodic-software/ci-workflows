/**
 * Batch execution helpers for collapsing multi-subcommand workflow steps into one Node process.
 */

import { readFileSync } from "node:fs";

/**
 * Parse a `batch` payload file (either a JSON array of steps or `{ steps: [...] }`).
 * @param {string | undefined} payloadFile
 * @param {unknown} [inlinePayload]
 * @returns {readonly Record<string, any>[]}
 */
export function readBatchSteps(payloadFile, inlinePayload = undefined) {
  let raw = inlinePayload;
  if (raw === undefined) {
    if (!payloadFile) {
      throw new Error("batch command requires payload-file");
    }
    raw = JSON.parse(readFileSync(payloadFile, "utf8"));
  }
  const steps = Array.isArray(raw)
    ? raw
    : raw &&
        typeof raw === "object" &&
        Array.isArray(/** @type {any} */ (raw).steps)
      ? /** @type {any} */ (raw).steps
      : null;
  if (!steps) {
    throw new Error(
      "batch payload must be a JSON array of steps or an object with a steps array",
    );
  }
  const seenIds = new Set();
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new Error("each batch step must be a JSON object");
    }
    const id = typeof step.id === "string" ? step.id.trim() : "";
    const cmd = typeof step.command === "string" ? step.command.trim() : "";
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
  return steps;
}

/**
 * Build execution context for a single batch step inheriting defaults from `base`.
 * @param {Record<string, any>} base
 * @param {Record<string, any>} step
 */
export function buildStepContext(base, step) {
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
      ? { allowWorkspaceOverride: step.allowWorkspaceOverride }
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

/**
 * Finalize aggregated batch results into standard `{ outputs, summaryMarkdown }`.
 * @param {readonly { id: string; command: string; outputs: Record<string, string>; summaryMarkdown: string }[]} executed
 */
export function finalizeBatchResult(executed) {
  /** @type {Record<string, string>} */
  const mergedOutputs = {};
  /** @type {Record<string, { command: string; outputs: Record<string, string>; summaryMarkdown: string }>} */
  const resultsById = {};
  /** @type {string[]} */
  const summaries = [];
  for (const entry of executed) {
    resultsById[entry.id] = {
      command: entry.command,
      outputs: entry.outputs,
      summaryMarkdown: entry.summaryMarkdown,
    };
    for (const [k, v] of Object.entries(entry.outputs)) {
      if (k !== "result-json") {
        mergedOutputs[k] = v;
      }
    }
    if (entry.summaryMarkdown) {
      summaries.push(entry.summaryMarkdown);
    }
  }
  return {
    outputs: {
      ...mergedOutputs,
      "result-json": JSON.stringify({
        order: executed.map((e) => e.id),
        results: resultsById,
      }),
    },
    summaryMarkdown: summaries.join("\n\n"),
  };
}
