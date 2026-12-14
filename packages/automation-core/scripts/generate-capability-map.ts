#!/usr/bin/env node
/**
 * Generates a deterministic Markdown capability map and JSON inventory from
 * `packages/automation-core/src/capabilities/` prompt manifests.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface CapabilityPromptEntry {
  readonly capability: string;
  readonly stage: string;
  readonly directory: string;
  readonly promptPath: string;
  readonly manifestPath: string;
  readonly outputSchema: string;
  readonly allowedEffects: readonly string[];
  readonly maxBytes: number;
  readonly workType: string;
  readonly requireRunProvenEvidence: boolean;
}

export interface CapabilityMapOutput {
  readonly entries: readonly CapabilityPromptEntry[];
  readonly markdown: string;
  readonly json: string;
}

function collectManifestFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const manifests: string[] = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      manifests.push(...collectManifestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".manifest.json")) {
      manifests.push(full);
    }
  }
  return manifests;
}

function toPosixRelative(repoRoot: string, targetPath: string): string {
  return path.relative(repoRoot, targetPath).split(path.sep).join("/");
}

/**
 * Collect prompt manifest metadata and build deterministic Markdown + JSON outputs.
 */
export function buildCapabilityMap({
  repoRoot,
  capabilitiesDir = path.join(
    repoRoot,
    "packages",
    "automation-core",
    "src",
    "capabilities",
  ),
}: {
  readonly repoRoot: string;
  readonly capabilitiesDir?: string | undefined;
}): CapabilityMapOutput {
  const manifestFiles = collectManifestFiles(capabilitiesDir);
  const entries: CapabilityPromptEntry[] = [];

  for (const manifestFile of manifestFiles) {
    const raw = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<
      string,
      unknown
    >;
    const stem = path.basename(manifestFile, ".manifest.json");
    const dir = path.dirname(manifestFile);
    const mdFile = path.join(dir, `${stem}.md`);
    const allowedEffects = Array.isArray(raw.allowedEffects)
      ? raw.allowedEffects.filter((v): v is string => typeof v === "string")
      : [];
    entries.push({
      capability: String(raw.capability ?? ""),
      stage: String(raw.stage ?? ""),
      directory: path.basename(dir),
      promptPath: toPosixRelative(repoRoot, mdFile),
      manifestPath: toPosixRelative(repoRoot, manifestFile),
      outputSchema: String(raw.outputSchema ?? ""),
      allowedEffects,
      maxBytes: Number(raw.maxBytes ?? 0),
      workType: typeof raw.workType === "string" ? raw.workType : "",
      requireRunProvenEvidence: raw.requireRunProvenEvidence === true,
    });
  }

  entries.sort(
    (a, b) =>
      a.capability.localeCompare(b.capability) ||
      a.stage.localeCompare(b.stage),
  );

  const lines = [
    "# Automation Capability Map",
    "",
    "| Capability | Stage | Effects | Max Bytes | Evidence | Prompt | Output Schema |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of entries) {
    lines.push(
      `| \`${entry.capability}\` | \`${entry.stage}\` | ${entry.allowedEffects.join(", ")} | ${entry.maxBytes} | ${entry.requireRunProvenEvidence ? "run-proven" : "standard"} | \`${entry.promptPath}\` | \`${entry.outputSchema}\` |`,
    );
  }
  lines.push("");

  return {
    entries,
    markdown: lines.join("\n"),
    json: `${JSON.stringify({ schemaVersion: 1, capabilities: entries }, null, 2)}\n`,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const outArgIndex = process.argv.indexOf("--write");
  const result = buildCapabilityMap({ repoRoot });
  if (outArgIndex !== -1 && process.argv[outArgIndex + 1]) {
    const outPath = path.resolve(
      process.cwd(),
      process.argv[outArgIndex + 1] ?? "",
    );
    writeFileSync(
      outPath,
      outPath.endsWith(".json") ? result.json : result.markdown,
      "utf8",
    );
  } else {
    process.stdout.write(result.markdown);
  }
}
