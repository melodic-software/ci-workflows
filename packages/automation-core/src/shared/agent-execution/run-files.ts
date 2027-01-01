import fs from "node:fs";

import type { AgentInvocation } from "#shared/kernel/index.ts";
import { readOutputSchema } from "#shared/runtime/index.ts";

import { describeMissingCheckTools } from "./missing-check-tools.ts";

interface RunFiles {
  readonly invocation: AgentInvocation;
  readonly promptText?: string | undefined;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
}

export function loadJsonSchema(input: RunFiles): Readonly<Record<string, unknown>> | undefined {
  if (input.jsonSchema !== undefined) {
    return input.jsonSchema;
  }
  const schemaPath = input.invocation.jsonSchemaPath;
  if (schemaPath === undefined || schemaPath.trim() === "" || !fs.existsSync(schemaPath)) {
    return undefined;
  }
  return readOutputSchema(schemaPath);
}

function readPromptText(input: RunFiles): string {
  if (input.promptText !== undefined) {
    return input.promptText;
  }
  if (input.invocation.promptPath.trim() !== "" && fs.existsSync(input.invocation.promptPath)) {
    return fs.readFileSync(input.invocation.promptPath, "utf8");
  }
  return "";
}

export function loadPromptText(input: RunFiles): string {
  return readPromptText(input) + describeMissingCheckTools();
}
