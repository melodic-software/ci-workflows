import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import process from "node:process";

const INVALID_KEY_PATTERN = /[\r\n=]/u;

export interface FormatGithubOutputOptions {
  readonly alwaysHeredoc?: boolean;
}

export interface WriteGithubOutputsOptions extends FormatGithubOutputOptions {
  readonly requireOutputPath?: boolean;
}

export function formatGithubOutputEntry(
  key: string,
  value: string,
  options: FormatGithubOutputOptions = {},
): string {
  if (key.length === 0 || INVALID_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid GITHUB_OUTPUT key: ${JSON.stringify(key)}`);
  }
  const normalized = String(value);
  if (options.alwaysHeredoc || normalized.includes("\n") || normalized.includes("\r")) {
    const delimiter = `EOF_${randomUUID().replaceAll("-", "")}`;
    return `${key}<<${delimiter}\n${normalized}\n${delimiter}\n`;
  }
  return `${key}=${normalized}\n`;
}

export function formatGithubOutputs(
  outputs: Readonly<Record<string, string | number | boolean | null | undefined>>,
  options: FormatGithubOutputOptions = {},
): string {
  let buffer = "";
  for (const [key, value] of Object.entries(outputs)) {
    if (value === undefined) continue;
    buffer += formatGithubOutputEntry(key, value === null ? "" : String(value), options);
  }
  return buffer;
}

export function appendGithubOutputRaw(
  content: string,
  outputPath = process.env.GITHUB_OUTPUT,
): void {
  if (content.length === 0) return;
  if (outputPath && outputPath.length > 0) {
    appendFileSync(outputPath, content, "utf8");
  } else {
    process.stdout.write(content);
  }
}

export function writeGithubOutputs(
  outputs: Readonly<Record<string, string | number | boolean | null | undefined>>,
  outputPath = process.env.GITHUB_OUTPUT,
  options: WriteGithubOutputsOptions = {},
): void {
  if (!outputPath || outputPath.length === 0) {
    if (options.requireOutputPath) {
      throw new Error("GITHUB_OUTPUT is not set");
    }
    return;
  }
  const serialized = formatGithubOutputs(outputs, options);
  if (serialized.length === 0) return;
  appendFileSync(outputPath, serialized, "utf8");
}
