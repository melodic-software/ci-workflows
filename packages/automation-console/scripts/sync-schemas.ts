#!/usr/bin/env node
/**
 * Sync and parity-check canonical JSON schemas from the monorepo root
 * `schemas/v1/*.schema.json` into `packages/automation-console/schemas/v1/`.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SCHEMA_MARKER_REL = path.join("schemas", "v1", "automation.schema.json");

export interface SyncSchemasResult {
  readonly ok: boolean;
  readonly mode: "check" | "sync";
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly synced: readonly string[];
  readonly removed: readonly string[];
  readonly drifted: readonly string[];
  readonly unchanged: readonly string[];
}

/**
 * Walk parent directories from `startDir` to locate the monorepo root
 * containing `schemas/v1/automation.schema.json`.
 */
export function findMonorepoRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(current, SCHEMA_MARKER_REL))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function listSchemaFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".schema.json"))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Compare or synchronize `*.schema.json` files between monorepo root and package mirror.
 */
export function runSchemaSync(options: {
  readonly mode: "check" | "sync";
  readonly packageRoot?: string | undefined;
  readonly repoRoot?: string | undefined;
}): SyncSchemasResult {
  const pkgRoot = path.resolve(
    options.packageRoot ?? path.resolve(import.meta.dirname, ".."),
  );
  const resolvedRepoRoot =
    options.repoRoot !== undefined
      ? path.resolve(options.repoRoot)
      : findMonorepoRoot(path.dirname(pkgRoot));

  if (resolvedRepoRoot === null) {
    throw new Error(
      "Could not locate monorepo root containing schemas/v1/automation.schema.json",
    );
  }

  const sourceDir = path.join(resolvedRepoRoot, "schemas", "v1");
  const targetDir = path.join(pkgRoot, "schemas", "v1");
  const sourceFiles = listSchemaFiles(sourceDir);
  if (sourceFiles.length === 0) {
    throw new Error(`No *.schema.json files found in ${sourceDir}`);
  }

  const sourceSet = new Set(sourceFiles);
  const targetFiles = listSchemaFiles(targetDir);
  const synced: string[] = [];
  const removed: string[] = [];
  const drifted: string[] = [];
  const unchanged: string[] = [];

  if (options.mode === "sync") {
    mkdirSync(targetDir, { recursive: true });
  }

  for (const name of sourceFiles) {
    const srcContent = readFileSync(path.join(sourceDir, name), "utf8");
    const dstPath = path.join(targetDir, name);
    const dstContent = existsSync(dstPath)
      ? readFileSync(dstPath, "utf8")
      : null;
    if (dstContent === srcContent) {
      unchanged.push(name);
      continue;
    }
    if (options.mode === "sync") {
      writeFileSync(dstPath, srcContent, "utf8");
      synced.push(name);
    } else {
      drifted.push(name);
    }
  }

  for (const name of targetFiles) {
    if (sourceSet.has(name)) continue;
    if (options.mode === "sync") {
      rmSync(path.join(targetDir, name));
      removed.push(name);
    } else {
      drifted.push(`extra:${name}`);
    }
  }

  return Object.freeze({
    ok: drifted.length === 0,
    mode: options.mode,
    sourceDir,
    targetDir,
    synced: Object.freeze(synced),
    removed: Object.freeze(removed),
    drifted: Object.freeze(drifted),
    unchanged: Object.freeze(unchanged),
  });
}

function parseMode(argv: readonly string[]): "check" | "sync" | "help" {
  let hasCheck = false;
  let hasSync = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--check") {
      hasCheck = true;
    } else if (arg === "--sync") {
      hasSync = true;
    } else {
      throw new RangeError(`Unknown option: ${arg}`);
    }
  }
  if (hasCheck && hasSync) {
    throw new RangeError("Pass either --check or --sync, not both");
  }
  if (!hasCheck && !hasSync) {
    throw new RangeError("Expected --check or --sync");
  }
  return hasSync ? "sync" : "check";
}

const HELP_TEXT = "Usage: node scripts/sync-schemas.ts (--check | --sync)\n";

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  let mode: "check" | "sync" | "help";
  try {
    mode = parseMode(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n${HELP_TEXT}`);
    process.exitCode = 2;
    mode = "help";
  }

  if (mode === "help") {
    if (process.exitCode === undefined) {
      process.stdout.write(HELP_TEXT);
    }
  } else {
    try {
      const result = runSchemaSync({ mode });
      if (mode === "check") {
        if (result.ok) {
          process.stdout.write(
            `schemas/v1 in sync (${result.unchanged.length} file(s))\n`,
          );
        } else {
          process.stderr.write(
            `schemas/v1 out of sync: ${result.drifted.join(", ")}\n`,
          );
          process.exitCode = 1;
        }
      } else {
        process.stdout.write(
          `schemas/v1 synced: ${result.synced.length} updated, ${result.removed.length} removed, ${result.unchanged.length} unchanged\n`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`sync-schemas: ${message}\n`);
      process.exitCode = 1;
    }
  }
}
