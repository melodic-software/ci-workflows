#!/usr/bin/env node
/**
 * Validates co-located slice prompt `.md` and paired `.manifest.json` files against
 * `schemas/prompt-manifest.v1.schema.json` rules, progressive-disclosure byte budgets,
 * slice `README.md` (`<5 KB`) caps, and BiDi/invisible Unicode safety (MITRE ATLAS AML.CS0041).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Ajv } from "ajv";

const ALLOWED_EFFECTS = new Set([
  "read",
  "mutate-issue",
  "mutate-branch",
  "merge",
]);
const LANE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const OUTPUT_SCHEMA_PATTERN =
  /^(?:packages\/factory-core\/src\/slices\/[a-z0-9-]+|\.github\/prompts|schemas)\/[a-z0-9][a-z0-9._/-]*\.json$/u;
const BIDI_OR_TAG_PATTERN =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;
const MAX_HARD_BYTES = 3072;
const MAX_README_BYTES = 5120;
const DRAFT_07_SCHEMA = "http://json-schema.org/draft-07/schema#";

/**
 * Enforce Draft-07 compatibility on a lane outputSchema JSON file (Claude Code CLI
 * `--json-schema` uses Ajv without Draft 2020-12 meta-schemas registered), and that it
 * compiles in Ajv strict mode (https://ajv.js.org/strict-mode.html).
 * @param {string} schemaPath
 * @param {string} stem
 * @param {string[]} errors
 */
function validateOutputSchema(schemaPath, stem, errors) {
  let schema;
  try {
    schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  } catch (error) {
    errors.push(
      `${stem}.manifest.json: outputSchema is invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
    return;
  }

  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    errors.push(`${stem}.manifest.json: outputSchema must be a JSON object`);
    return;
  }

  if (schema.$schema !== undefined && schema.$schema !== DRAFT_07_SCHEMA) {
    errors.push(
      `${stem}.manifest.json: outputSchema $schema must be ${DRAFT_07_SCHEMA} or omitted (got ${JSON.stringify(schema.$schema)})`,
    );
    return;
  }

  try {
    new Ajv({ strict: true }).compile(schema);
  } catch (error) {
    errors.push(
      `${stem}.manifest.json: outputSchema does not compile in Ajv strict mode (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * Recursively collect directories to validate under `slicesDir` (or a single `promptsDir`).
 * @param {string} rootDir
 * @returns {string[]}
 */
function collectPromptDirs(rootDir) {
  if (!existsSync(rootDir)) return [];
  /** @type {string[]} */
  const dirs = [];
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

/**
 * Validate prompt `.md` / `.manifest.json` pairs and slice `README.md` budgets.
 * @param {{ readonly repoRoot: string; readonly promptsDir?: string }} options
 */
export function validatePrompts({
  repoRoot,
  promptsDir = path.join(repoRoot, "packages", "factory-core", "src", "slices"),
}) {
  /** @type {string[]} */
  const errors = [];
  const targetDirs = collectPromptDirs(promptsDir);
  if (targetDirs.length === 0) {
    return { ok: true, checked: 0, errors };
  }

  let checked = 0;
  for (const dir of targetDirs) {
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

      let manifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch (error) {
        errors.push(
          `${stem}.manifest.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
        );
        continue;
      }

      if (
        manifest === null ||
        typeof manifest !== "object" ||
        Array.isArray(manifest)
      ) {
        errors.push(`${stem}.manifest.json: must be a JSON object`);
        continue;
      }
      if (manifest.schemaVersion !== 1) {
        errors.push(`${stem}.manifest.json: schemaVersion must be 1`);
      }
      if (
        typeof manifest.lane !== "string" ||
        !LANE_PATTERN.test(manifest.lane)
      ) {
        errors.push(`${stem}.manifest.json: invalid lane identifier`);
      }
      if (
        typeof manifest.effect !== "string" ||
        !ALLOWED_EFFECTS.has(manifest.effect)
      ) {
        errors.push(`${stem}.manifest.json: invalid effect`);
      }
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
          validateOutputSchema(outputSchemaPath, stem, errors);
        }
      }
      const maxBytes = manifest.maxBytes;
      if (
        !Number.isInteger(maxBytes) ||
        maxBytes < 256 ||
        maxBytes > MAX_HARD_BYTES
      ) {
        errors.push(
          `${stem}.manifest.json: maxBytes must be an integer between 256 and ${MAX_HARD_BYTES}`,
        );
      }

      const size = statSync(mdPath).size;
      const cap =
        Number.isInteger(maxBytes) && maxBytes <= MAX_HARD_BYTES
          ? maxBytes
          : MAX_HARD_BYTES;
      if (size === 0) {
        errors.push(`${entry.name}: prompt file is empty`);
      }
      if (size > cap) {
        errors.push(
          `${entry.name}: ${size} bytes exceeds budget of ${cap} bytes`,
        );
      }

      const mdText = readFileSync(mdPath, "utf8");
      if (BIDI_OR_TAG_PATTERN.test(mdText)) {
        errors.push(`${entry.name}: contains forbidden BiDi/invisible Unicode`);
      }
    }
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
