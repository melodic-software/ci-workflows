#!/usr/bin/env node
/**
 * Validates `.github/prompts/*.md` and paired `.manifest.json` files against
 * `schemas/prompt-manifest.v1.schema.json` rules, progressive-disclosure byte budgets,
 * and BiDi/invisible Unicode safety (MITRE ATLAS AML.CS0041).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const ALLOWED_EFFECTS = new Set([
  "read",
  "mutate-issue",
  "mutate-branch",
  "merge",
]);
const LANE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const OUTPUT_SCHEMA_PATTERN =
  /^(?:\.github\/prompts|schemas)\/[a-z0-9][a-z0-9._/-]*\.json$/u;
const BIDI_OR_TAG_PATTERN =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;
const MAX_HARD_BYTES = 3072;

/**
 * Validate a prompts directory relative to `repoRoot`.
 * @param {{ readonly repoRoot: string; readonly promptsDir?: string }} options
 */
export function validatePrompts({
  repoRoot,
  promptsDir = path.join(repoRoot, ".github", "prompts"),
}) {
  /** @type {string[]} */
  const errors = [];
  if (!existsSync(promptsDir)) {
    return { ok: true, checked: 0, errors };
  }
  const entries = readdirSync(promptsDir, { withFileTypes: true })
    .filter(
      (e) => e.isFile() && e.name.endsWith(".md") && e.name !== "README.md",
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const stem = entry.name.slice(0, -3);
    const mdPath = path.join(promptsDir, entry.name);
    const manifestPath = path.join(promptsDir, `${stem}.manifest.json`);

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
    } else if (!existsSync(path.join(repoRoot, manifest.outputSchema))) {
      errors.push(
        `${stem}.manifest.json: outputSchema not found (${manifest.outputSchema})`,
      );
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

  return { ok: errors.length === 0, checked: entries.length, errors };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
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
