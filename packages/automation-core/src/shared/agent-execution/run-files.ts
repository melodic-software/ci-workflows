import fs from "node:fs";

import type { AgentInvocation } from "#shared/kernel/index.ts";
import { readOutputSchema } from "#shared/runtime/index.ts";

import { describeMissingCheckTools } from "./missing-check-tools.ts";

export const PREFLIGHT_CHECK_INSTRUCTION =
  "Before you hand in, run `gh-preflight check --changed --profile full` and repair every finding. After a repair, run it again. Give it no `--base`: it compares with the base branch of this run, so it also checks what you committed. Report a check that could not run (no base, tool or package) as not run, never as passed; go on.";

interface RunFiles {
  readonly invocation: AgentInvocation;
  readonly promptText?: string | undefined;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly exportPatchOnSuccess?: boolean | undefined;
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

export function describePreflightCheck(exportPatchOnSuccess?: boolean): string {
  if (!exportPatchOnSuccess) return "";
  return `\n\n${PREFLIGHT_CHECK_INSTRUCTION}\n`;
}

export function loadPromptText(input: RunFiles): string {
  return (
    readPromptText(input) +
    describePreflightCheck(input.exportPatchOnSuccess) +
    describeMissingCheckTools()
  );
}
