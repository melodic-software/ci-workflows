/**
 * Architecture scanning context preparation subcommand (`prepare-architecture-context`).
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { extractTelemetryHotspots } from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
  writePrettyJsonFile,
} from "./shared.ts";

function resolveSafeFile(
  workspaceDir: string,
  candidatePath: string,
): string | undefined {
  const resolved = path.resolve(workspaceDir, candidatePath);
  const rel = path.relative(workspaceDir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return existsSync(resolved) ? resolved : undefined;
}

function readOptionalTelemetryText(
  workspaceDir: string,
  payload: Readonly<Record<string, unknown>>,
  configuredPath: string | undefined,
): string | undefined {
  if (typeof payload.telemetrySummaryJson === "string") {
    return payload.telemetrySummaryJson;
  }
  if (
    payload.telemetrySummary !== undefined &&
    typeof payload.telemetrySummary === "object" &&
    payload.telemetrySummary !== null
  ) {
    return JSON.stringify(payload.telemetrySummary);
  }
  const explicitDir =
    typeof payload.telemetryDir === "string" &&
    payload.telemetryDir.trim() !== ""
      ? payload.telemetryDir.trim()
      : undefined;
  if (explicitDir !== undefined && existsSync(explicitDir)) {
    const match = collectJsonFiles(explicitDir).find((f) =>
      path.basename(f).includes("telemetry-summary"),
    );
    if (match !== undefined) {
      return readFileSync(match, "utf8");
    }
  }
  const candidates = [
    typeof payload.telemetrySummaryFile === "string"
      ? payload.telemetrySummaryFile
      : undefined,
    configuredPath,
    ".automation-context/telemetry-summary.v1.json",
    "telemetry-summary.v1.json",
  ].filter((v): v is string => typeof v === "string" && v.trim() !== "");

  for (const candidate of candidates) {
    const absPath = path.isAbsolute(candidate)
      ? candidate
      : resolveSafeFile(workspaceDir, candidate);
    if (absPath !== undefined && existsSync(absPath)) {
      return readFileSync(absPath, "utf8");
    }
  }
  return undefined;
}

function resolvePartitionSummary(rawPartition: string): {
  readonly label: string;
  readonly partitionCount: number;
} {
  const trimmed = rawPartition.trim();
  if (trimmed === "") return { label: "full", partitionCount: 1 };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { readonly partition?: unknown };
      if (Array.isArray(parsed.partition) && parsed.partition.length > 0) {
        return {
          label: "partitioned",
          partitionCount: parsed.partition.length,
        };
      }
    } catch {
      return { label: trimmed, partitionCount: 1 };
    }
  }
  return { label: trimmed, partitionCount: 1 };
}

function handlePrepareArchitectureContext(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const stageCfg = config.stages["architecture-scanning"];
  const telemetryEnabled = stageCfg?.telemetrySummaryEnabled ?? true;
  const rawTelemetry = telemetryEnabled
    ? readOptionalTelemetryText(
        ctx.workspaceDir,
        payload,
        stageCfg?.telemetrySummaryPath,
      )
    : undefined;
  const telemetryHotspots = extractTelemetryHotspots(rawTelemetry);

  const partInfo = resolvePartitionSummary(
    typeof payload.partition === "string" ? payload.partition : "",
  );
  const maxOpenIssues = stageCfg?.maxOpenIssues ?? 10;
  const maxProposalsPerRun = stageCfg?.maxProposalsPerRun ?? 5;
  const labels = stageCfg?.labels ?? ["architecture", "proposal", "automation"];

  const contextDoc = {
    schemaVersion: 1,
    stage: "architecture-scanning",
    partition: partInfo.label,
    repository:
      typeof payload.repository === "string" ? payload.repository : undefined,
    headSha: typeof payload.headSha === "string" ? payload.headSha : undefined,
    config: {
      maxOpenIssues,
      maxProposalsPerRun,
      cadenceDays: stageCfg?.cadenceDays ?? 7,
      labels,
      telemetryEnabled,
    },
    telemetryHotspots,
  };

  const contextOutputFile =
    typeof payload.contextOutputFile === "string" &&
    payload.contextOutputFile.trim() !== ""
      ? payload.contextOutputFile
      : path.join(ctx.workspaceDir, ".automation-context", "context.json");
  writePrettyJsonFile(contextOutputFile, contextDoc);

  return {
    outputs: {
      "telemetry-available": String(telemetryHotspots.available),
      "hotspot-count": String(telemetryHotspots.hotspots.length),
      "partition-count": String(partInfo.partitionCount),
      "max-open-issues": String(maxOpenIssues),
      "max-proposals-per-run": String(maxProposalsPerRun),
      "labels-json": JSON.stringify(labels),
      "context-file": contextOutputFile,
      "result-json": JSON.stringify(contextDoc),
    },
    summaryMarkdown: telemetryHotspots.advisoryMarkdown,
  };
}

export const SCAN_ARCHITECTURE_CONTEXT_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["prepare-architecture-context", handlePrepareArchitectureContext]];
