#!/usr/bin/env node
/**
 * Validates co-located capability prompt `.md`, paired `.manifest.json`, and
 * referenced output schemas under `packages/automation-core/src/capabilities/`,
 * requiring output schemas that are Draft-07 (or omit `$schema`) and compile in Ajv
 * strict mode (https://ajv.js.org/strict-mode.html), progressive-disclosure byte
 * budgets, capability `README.md` (`<5 KB`) caps, and BiDi/invisible Unicode safety
 * (MITRE ATLAS AML.CS0041).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Ajv } from "ajv";

export const ALLOWED_EFFECTS = new Set([
  "read-only",
  "comment",
  "label",
  "issue-write",
  "branch-push",
  "pull-request-write",
  "merge-queue",
]);

export const KEBAB_CASE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
export const OUTPUT_SCHEMA_PATTERN =
  /^(?:packages\/automation-core\/src\/capabilities\/[a-z0-9-]+|schemas\/v1)\/[a-z0-9][a-z0-9._/-]*\.json$/u;
export const BIDI_OR_TAG_PATTERN = new RegExp(
  [
    "\\u0000",
    "\\u061C",
    "\\u200B-\\u200F",
    "\\u202A-\\u202E",
    "\\u2060-\\u2064",
    "\\u2066-\\u2069",
    "\\uFE00-\\uFE0F",
    "\\uFEFF",
    "\\u{E0000}-\\u{E007F}",
    "\\u{E0100}-\\u{E01EF}",
  ]
    .join("")
    .replace(/^/, "[")
    .concat("]"),
  "u",
);
export const MAX_HARD_BYTES = 3072;
export const MIN_BUDGET_BYTES = 256;
export const MAX_README_BYTES = 5120;

export const ALLOWED_SCHEMA_URIS = new Set([
  "http://json-schema.org/draft-07/schema#",
]);

export interface ValidatePromptsOptions {
  readonly repoRoot: string;
  readonly promptsDir?: string | undefined;
}

export interface ValidatePromptsResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly errors: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateOutputSchemaFile(
  schemaPath: string,
  stem: string,
  errors: string[],
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(schemaPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(
      `${stem}.manifest.json: outputSchema is invalid JSON (${message})`,
    );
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

function validateManifestEffects(
  rawEffects: unknown,
  stem: string,
  errors: string[],
): void {
  if (!Array.isArray(rawEffects) || rawEffects.length === 0) {
    errors.push(
      `${stem}.manifest.json: allowedEffects must be a non-empty array`,
    );
    return;
  }
  const seen = new Set<string>();
  for (const item of rawEffects) {
    if (typeof item !== "string" || !ALLOWED_EFFECTS.has(item)) {
      errors.push(
        `${stem}.manifest.json: invalid allowedEffects entry (${JSON.stringify(item)})`,
      );
    } else if (seen.has(item)) {
      errors.push(
        `${stem}.manifest.json: duplicate allowedEffects entry (${item})`,
      );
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
): number {
  if (manifest.schemaVersion !== 1) {
    errors.push(`${stem}.manifest.json: schemaVersion must be 1`);
  }
  if (
    typeof manifest.capability !== "string" ||
    !KEBAB_CASE_PATTERN.test(manifest.capability)
  ) {
    errors.push(`${stem}.manifest.json: invalid capability identifier`);
  }
  if (
    typeof manifest.stage !== "string" ||
    !KEBAB_CASE_PATTERN.test(manifest.stage)
  ) {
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
    if (!existsSync(outputSchemaPath)) {
      errors.push(
        `${stem}.manifest.json: outputSchema not found (${manifest.outputSchema})`,
      );
    } else {
      validateOutputSchemaFile(outputSchemaPath, stem, errors);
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
    return MAX_HARD_BYTES;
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

function validatePromptFile(
  mdPath: string,
  entryName: string,
  budgetBytes: number,
  errors: string[],
): void {
  const size = statSync(mdPath).size;
  if (size === 0) {
    errors.push(`${entryName}: prompt file is empty`);
  }
  if (size > budgetBytes) {
    errors.push(
      `${entryName}: ${size} bytes exceeds budget of ${budgetBytes} bytes`,
    );
  }
  const mdText = readFileSync(mdPath, "utf8");
  if (BIDI_OR_TAG_PATTERN.test(mdText)) {
    errors.push(`${entryName}: contains forbidden BiDi/invisible Unicode`);
  }
}

function validateCapabilityDir(
  dir: string,
  repoRoot: string,
  errors: string[],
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
    .filter(
      (e) => e.isFile() && e.name.endsWith(".md") && e.name !== "README.md",
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  let checked = 0;
  for (const entry of entries) {
    checked += 1;
    const stem = entry.name.slice(0, -3);
    const mdPath = path.join(dir, entry.name);
    const manifestPath = path.join(dir, `${stem}.manifest.json`);

    if (!existsSync(manifestPath)) {
      errors.push(
        `${entry.name}: missing paired manifest ${stem}.manifest.json`,
      );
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

    const cap = validateManifestFields(rawManifest, stem, repoRoot, errors);
    validatePromptFile(mdPath, entry.name, cap, errors);
  }
  return checked;
}

/**
 * Validate capability prompt `.md` / `.manifest.json` pairs, JSON schemas, and `README.md` caps.
 */
export function validatePrompts({
  repoRoot,
  promptsDir = path.join(
    repoRoot,
    "packages",
    "automation-core",
    "src",
    "capabilities",
  ),
}: ValidatePromptsOptions): ValidatePromptsResult {
  const errors: string[] = [];
  const targetDirs = collectPromptDirs(promptsDir);
  if (targetDirs.length === 0) {
    return { ok: true, checked: 0, errors };
  }

  let checked = 0;
  for (const dir of targetDirs) {
    checked += validateCapabilityDir(dir, repoRoot, errors);
  }
  return { ok: errors.length === 0, checked, errors };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const result = validatePrompts({ repoRoot });
  if (!result.ok) {
    for (const errMsg of result.errors) {
      console.error(`prompt-validation: ${errMsg}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `prompt-validation: ${result.checked} prompt(s) valid under budget.`,
    );
  }
}
