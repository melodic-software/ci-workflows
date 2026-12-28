#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { Ajv } from "ajv";

import {
  KEBAB_CASE_PATTERN,
  ALLOWED_EFFECTS as KERNEL_ALLOWED_EFFECTS,
} from "#shared/kernel/index.ts";
import {
  composePrompt,
  parsePromptSections,
  stripBiDiControlChars,
} from "#shared/presentation/index.ts";
import { renderPublisherPaths } from "#shared/presentation/publisher-paths.ts";

export const ALLOWED_EFFECTS: ReadonlySet<string> = new Set(KERNEL_ALLOWED_EFFECTS);
export { KEBAB_CASE_PATTERN };
export const OUTPUT_SCHEMA_PATTERN =
  /^(?:packages\/automation-core\/src\/capabilities\/[a-z0-9-]+|schemas\/v1)\/[a-z0-9][a-z0-9._/-]*\.json$/u;
const JSON_OUTPUT_DIRECTIVE_PATTERN =
  /\b(?:emit|return)\s+(?:(?:only|exactly|a|single|one|valid)\s+)*json\b[^.!?;#]*?(?:\.schema\.json|\bschema)\b/giu;
const MAX_JSON_OUTPUT_DIRECTIVES = 1;
export const SOFT_BUDGET_BYTES = 3072;
export const MAX_HARD_BYTES = 16384;
export const MIN_BUDGET_BYTES = 256;
export const MAX_README_BYTES = 5120;

export const ALLOWED_SCHEMA_URIS = new Set(["http://json-schema.org/draft-07/schema#"]);

export interface ValidatePromptsOptions {
  readonly repoRoot: string;
  readonly promptsDir?: string | undefined;
}

export interface ValidatePromptsResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateOutputSchemaFile(schemaPath: string, stem: string, errors: string[]): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(schemaPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`${stem}.manifest.json: outputSchema is invalid JSON (${message})`);
    return;
  }

  if (!isPlainRecord(parsed)) {
    errors.push(`${stem}.manifest.json: outputSchema must be a JSON object`);
    return;
  }

  const schemaDecl = parsed.$schema;
  if (
    schemaDecl !== undefined &&
    (typeof schemaDecl !== "string" || !ALLOWED_SCHEMA_URIS.has(schemaDecl))
  ) {
    errors.push(
      `${stem}.manifest.json: outputSchema $schema must be Draft-07 or omitted, since the Claude Code CLI rejects other dialects in --json-schema (got ${JSON.stringify(schemaDecl)})`,
    );
    return;
  }

  try {
    new Ajv({ strict: true }).compile(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(
      `${stem}.manifest.json: outputSchema does not compile in Ajv strict mode (${message})`,
    );
  }
}

function validateManifestEffects(rawEffects: unknown, stem: string, errors: string[]): void {
  if (!Array.isArray(rawEffects) || rawEffects.length === 0) {
    errors.push(`${stem}.manifest.json: allowedEffects must be a non-empty array`);
    return;
  }
  const seen = new Set<string>();
  for (const item of rawEffects) {
    if (typeof item !== "string" || !ALLOWED_EFFECTS.has(item)) {
      errors.push(`${stem}.manifest.json: invalid allowedEffects entry (${JSON.stringify(item)})`);
    } else if (seen.has(item)) {
      errors.push(`${stem}.manifest.json: duplicate allowedEffects entry (${item})`);
    } else {
      seen.add(item);
    }
  }
}

function validateManifestFields(
  manifest: Record<string, unknown>,
  stem: string,
  repoRoot: string,
  errors: string[],
  warnings: string[],
): number {
  if (manifest.schemaVersion !== 1) {
    errors.push(`${stem}.manifest.json: schemaVersion must be 1`);
  }
  if (typeof manifest.capability !== "string" || !KEBAB_CASE_PATTERN.test(manifest.capability)) {
    errors.push(`${stem}.manifest.json: invalid capability identifier`);
  }
  if (typeof manifest.stage !== "string" || !KEBAB_CASE_PATTERN.test(manifest.stage)) {
    errors.push(`${stem}.manifest.json: invalid stage identifier`);
  }
  validateManifestEffects(manifest.allowedEffects, stem, errors);

  if (
    typeof manifest.outputSchema !== "string" ||
    !OUTPUT_SCHEMA_PATTERN.test(manifest.outputSchema)
  ) {
    errors.push(`${stem}.manifest.json: invalid outputSchema path`);
  } else {
    const outputSchemaPath = path.join(repoRoot, manifest.outputSchema);
    if (existsSync(outputSchemaPath)) {
      validateOutputSchemaFile(outputSchemaPath, stem, errors);
    } else {
      errors.push(`${stem}.manifest.json: outputSchema not found (${manifest.outputSchema})`);
    }
  }

  const maxBytes = manifest.maxBytes;
  if (
    typeof maxBytes !== "number" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < MIN_BUDGET_BYTES ||
    maxBytes > MAX_HARD_BYTES
  ) {
    errors.push(
      `${stem}.manifest.json: maxBytes must be an integer between ${MIN_BUDGET_BYTES} and ${MAX_HARD_BYTES}`,
    );
    return SOFT_BUDGET_BYTES;
  }
  if (maxBytes > SOFT_BUDGET_BYTES) {
    warnings.push(
      `${stem}.manifest.json: maxBytes (${maxBytes}) exceeds soft ${SOFT_BUDGET_BYTES}-byte target`,
    );
  }
  return maxBytes;
}

function collectPromptDirs(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const dirs: string[] = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  let hasMarkdown = false;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      dirs.push(...collectPromptDirs(path.join(rootDir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      hasMarkdown = true;
    }
  }
  if (hasMarkdown) {
    dirs.push(rootDir);
  }
  return dirs;
}

interface ValidatePromptFileInput {
  readonly mdPath: string;
  readonly entryName: string;
  readonly budgetBytes: number;
  readonly sections: unknown;
}

function validatePromptFile(
  input: ValidatePromptFileInput,
  errors: string[],
  warnings: string[],
): void {
  const { mdPath, entryName, budgetBytes, sections } = input;
  const mdText = renderPublisherPaths(readFileSync(mdPath, "utf8"));
  const size = Buffer.byteLength(mdText);
  if (size === 0) {
    errors.push(`${entryName}: prompt file is empty`);
  }
  if (size > MAX_HARD_BYTES) {
    errors.push(`${entryName}: ${size} bytes exceeds hard cap of ${MAX_HARD_BYTES} bytes`);
  } else if (size > budgetBytes) {
    warnings.push(`${entryName}: ${size} bytes exceeds soft budget of ${budgetBytes} bytes`);
  }
  if (stripBiDiControlChars(mdText) !== mdText) {
    errors.push(`${entryName}: contains forbidden BiDi/invisible Unicode`);
  }
  const directives = mdText.match(JSON_OUTPUT_DIRECTIVE_PATTERN);
  if (directives && directives.length > MAX_JSON_OUTPUT_DIRECTIVES) {
    errors.push(
      `${entryName}: keep only one JSON output schema directive, in ## Output when present`,
    );
  }
  try {
    composePrompt(mdText, parsePromptSections(sections), null, entryName);
  } catch (error) {
    errors.push(`${entryName}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateCapabilityDir(
  dir: string,
  repoRoot: string,
  errors: string[],
  warnings: string[],
): number {
  const readmePath = path.join(dir, "README.md");
  if (existsSync(readmePath)) {
    const readmeSize = statSync(readmePath).size;
    if (readmeSize >= MAX_README_BYTES) {
      errors.push(
        `${path.relative(repoRoot, readmePath)}: ${readmeSize} bytes exceeds ${MAX_README_BYTES}-byte (<5KB) cap`,
      );
    }
  }

  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "README.md")
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const stem = entry.name.slice(0, -3);
    const mdPath = path.join(dir, entry.name);
    const manifestPath = path.join(dir, `${stem}.manifest.json`);

    if (!existsSync(manifestPath)) {
      errors.push(`${entry.name}: missing paired manifest ${stem}.manifest.json`);
      continue;
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${stem}.manifest.json: invalid JSON (${message})`);
      continue;
    }

    if (!isPlainRecord(rawManifest)) {
      errors.push(`${stem}.manifest.json: must be a JSON object`);
      continue;
    }

    const cap = validateManifestFields(rawManifest, stem, repoRoot, errors, warnings);
    validatePromptFile(
      { mdPath, entryName: entry.name, budgetBytes: cap, sections: rawManifest.sections },
      errors,
      warnings,
    );
  }
  return entries.length;
}

export function validatePrompts({
  repoRoot,
  promptsDir = path.join(repoRoot, "packages", "automation-core", "src", "capabilities"),
}: ValidatePromptsOptions): ValidatePromptsResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const targetDirs = collectPromptDirs(promptsDir);

  let checked = 0;
  for (const dir of targetDirs) {
    checked += validateCapabilityDir(dir, repoRoot, errors, warnings);
  }
  return { ok: errors.length === 0, checked, errors, warnings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const result = validatePrompts({ repoRoot });
  for (const warning of result.warnings) {
    process.stderr.write(`prompt-validation warning: ${warning}\n`);
  }
  if (result.ok) {
    process.stdout.write(`prompt-validation: ${result.checked} prompt(s) valid.\n`);
  } else {
    for (const errMsg of result.errors) {
      process.stderr.write(`prompt-validation: ${errMsg}\n`);
    }
    process.exitCode = 1;
  }
}
