/**
 * Standalone JSON payload readers and artifact writers for `run-automation-core` subcommands.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export function collectJsonFiles(rootDir: string, prefix?: string): string[] {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectJsonFiles(full, prefix));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".json") &&
      (prefix === undefined || entry.name.startsWith(prefix))
    ) {
      found.push(full);
    }
  }
  return found.sort();
}

export function writePrettyJsonFile(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write `body` to the payload's `outputFile`, when it names one. */
export function writeRequestedOutputFile(
  payload: Readonly<Record<string, unknown>>,
  body: string,
): void {
  const outputFile = nonBlankString(payload.outputFile);
  if (outputFile !== undefined) writeTextFile(outputFile, body);
}

/** The non-empty strings in a payload list; an empty list for any other value. */
export function toNonEmptyStrings(raw: unknown): readonly string[] {
  return toStrings(raw).filter((item) => item !== "");
}

/** The strings in a payload list, blank ones kept; an empty list for any other value. */
export function toStrings(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

export function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function readPayload(
  payloadFile: string | undefined,
  inlinePayload: unknown = undefined,
): Record<string, unknown> {
  let value = inlinePayload;
  if (value === undefined) {
    if (!payloadFile) {
      throw new Error("payload-file is required for this subcommand");
    }
    value = JSON.parse(readFileSync(payloadFile, "utf8"));
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("payload-file must contain a JSON object");
  }
  return value as Record<string, unknown>;
}

/** Add fields to the payload's `codexFallback` section, for the steps that read the file next. */
export function addCodexFallbackFields(
  payloadFile: string | undefined,
  fields: Readonly<Record<string, unknown>>,
): void {
  if (!payloadFile) return;
  const payload = readPayload(payloadFile);
  const section = payload.codexFallback;
  writePrettyJsonFile(payloadFile, {
    ...payload,
    codexFallback: {
      ...(section !== null && typeof section === "object" ? section : {}),
      ...fields,
    },
  });
}

export function readOptionalPayload(
  payloadFile: string | undefined,
  inlinePayload: unknown = undefined,
): Record<string, unknown> {
  return inlinePayload === undefined && !payloadFile
    ? {}
    : readPayload(payloadFile, inlinePayload);
}

/** Parse every JSON file under `rootDir`, leaving out documents of `skipMode`. */
export function readJsonDocuments(
  rootDir: string,
  skipMode: string,
): unknown[] {
  return collectJsonFiles(rootDir)
    .map((file) => JSON.parse(readFileSync(file, "utf8")) as unknown)
    .filter(
      (doc) => (doc as { readonly mode?: unknown } | null)?.mode !== skipMode,
    );
}

/** The run details that a summary card shows, for those the payload has. */
export function readCardProvenance(payload: Readonly<Record<string, unknown>>) {
  return {
    ...(typeof payload.headSha === "string"
      ? { headSha: payload.headSha }
      : {}),
    ...(typeof payload.model === "string" ? { model: payload.model } : {}),
    ...(typeof payload.provider === "string"
      ? { provider: payload.provider }
      : {}),
    ...(typeof payload.harness === "string"
      ? { harness: payload.harness }
      : {}),
    ...(typeof payload.workflowRunUrl === "string"
      ? { workflowRunUrl: payload.workflowRunUrl }
      : {}),
  };
}

export function writeTextFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

/** The untrimmed string, or undefined when the value is not a string or is blank. */
export function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
