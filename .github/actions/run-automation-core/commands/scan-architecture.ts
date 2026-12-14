/**
 * Architecture scanning filter, sealing, and proposal planning subcommand (`filter-architecture-disclosures`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  type ArchitectureProposalCandidate,
  buildSealedDisclosuresPayload,
  dropSecurityDisclosures,
  type ExistingArchitectureIssue,
  normalizeArchitectureScanOutput,
  parseSealPublicKey,
  planArchitectureProposals,
  renderArchitectureSummaryCard,
  sealLanePayload,
} from "#automation-core";
import { writeIsolatedOutputFile } from "#automation-core/agent-execution";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
  writePrettyJsonFile,
} from "./shared.ts";

const LEG_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  fallback: 3,
  primary: 2,
  subscription: 2,
  "api-key": 1,
});

const STRUCTURED_PARTITION_FILE_RE =
  /^automation-structured-output-.+?-(p[^-]+)-(fallback|primary|subscription|api-key)-(\d+)\.json$/u;

function selectWinningPartitionFiles(files: readonly string[]): string[] {
  const byPartition = new Map<
    string,
    { readonly file: string; readonly attempt: number; readonly prio: number }
  >();
  const standalone: string[] = [];

  for (const file of files) {
    const match = STRUCTURED_PARTITION_FILE_RE.exec(path.basename(file));
    if (!match) {
      standalone.push(file);
      continue;
    }
    const partId = match[1] ?? "";
    const leg = match[2] ?? "api-key";
    const attempt = Number.parseInt(match[3] ?? "0", 10);
    const prio = LEG_PRIORITY[leg] ?? 0;
    const prev = byPartition.get(partId);
    if (
      prev === undefined ||
      attempt > prev.attempt ||
      (attempt === prev.attempt && prio > prev.prio)
    ) {
      byPartition.set(partId, { file, attempt, prio });
    }
  }

  return [
    ...standalone,
    ...[...byPartition.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, entry]) => entry.file),
  ];
}

function collectPartitionOutputs(payload: Readonly<Record<string, unknown>>): {
  readonly proposals: readonly ArchitectureProposalCandidate[];
  readonly gaps: readonly string[];
  readonly harnessProblems: readonly string[];
} {
  const proposals: ArchitectureProposalCandidate[] = [];
  const gaps: string[] = [];
  const harnessProblems: string[] = [];
  const inputs: { readonly data: unknown; readonly partition?: string }[] = [];

  if (
    typeof payload.structuredOutputsDir === "string" &&
    payload.structuredOutputsDir.trim() !== ""
  ) {
    const winningFiles = selectWinningPartitionFiles(
      collectJsonFiles(payload.structuredOutputsDir.trim()),
    );
    for (const file of winningFiles) {
      const partMatch = STRUCTURED_PARTITION_FILE_RE.exec(path.basename(file));
      inputs.push({
        data: JSON.parse(readFileSync(file, "utf8")) as unknown,
        partition: partMatch?.[1] ?? path.basename(path.dirname(file)),
      });
    }
  }
  if (
    typeof payload.structuredOutputFile === "string" &&
    payload.structuredOutputFile &&
    existsSync(payload.structuredOutputFile)
  ) {
    inputs.push({
      data: JSON.parse(readFileSync(payload.structuredOutputFile, "utf8")),
      ...(typeof payload.partition === "string"
        ? { partition: payload.partition }
        : {}),
    });
  }
  if (Array.isArray(payload.structuredOutputFiles)) {
    for (const fileEntry of payload.structuredOutputFiles) {
      if (typeof fileEntry === "string" && existsSync(fileEntry)) {
        inputs.push({ data: JSON.parse(readFileSync(fileEntry, "utf8")) });
      }
    }
  }
  if (payload.scanOutput !== undefined) {
    inputs.push({ data: payload.scanOutput });
  }
  if (Array.isArray(payload.partitionOutputs)) {
    for (const part of payload.partitionOutputs) {
      if (typeof part === "object" && part !== null && !Array.isArray(part)) {
        const rec = part as Readonly<Record<string, unknown>>;
        inputs.push({
          data: rec.output ?? rec,
          ...(typeof rec.partition === "string"
            ? { partition: rec.partition }
            : {}),
        });
      }
    }
  }

  for (const entry of inputs) {
    const normalized = normalizeArchitectureScanOutput(
      entry.data,
      entry.partition,
    );
    proposals.push(...normalized.proposals);
    gaps.push(...normalized.gaps);
    harnessProblems.push(...normalized.harnessProblems);
  }
  return { proposals, gaps, harnessProblems };
}

function readExistingIssues(
  payload: Readonly<Record<string, unknown>>,
): readonly ExistingArchitectureIssue[] {
  const rawList =
    typeof payload.existingIssuesFile === "string" &&
    payload.existingIssuesFile.trim() !== "" &&
    existsSync(payload.existingIssuesFile)
      ? (JSON.parse(
          readFileSync(payload.existingIssuesFile, "utf8"),
        ) as unknown)
      : payload.existingIssues;

  if (!Array.isArray(rawList)) return [];
  const issues: ExistingArchitectureIssue[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Readonly<Record<string, unknown>>;
    if (typeof rec.number !== "number" || typeof rec.title !== "string") {
      continue;
    }
    const labels = Array.isArray(rec.labels)
      ? rec.labels
          .map((item) =>
            typeof item === "string"
              ? item
              : typeof item === "object" &&
                  item !== null &&
                  typeof (item as { readonly name?: unknown }).name === "string"
                ? (item as { readonly name: string }).name
                : "",
          )
          .filter((name) => name !== "")
      : undefined;
    issues.push({
      number: rec.number,
      title: rec.title,
      state: typeof rec.state === "string" ? rec.state : "open",
      ...(typeof rec.body === "string" ? { body: rec.body } : {}),
      ...(labels && labels.length > 0 ? { labels } : {}),
    });
  }
  return issues;
}

function writeOptionalSealedEnvelope(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
  disclosures: ReturnType<typeof dropSecurityDisclosures>["droppedDisclosures"],
  configSealKey: string | undefined,
): { readonly file: string; readonly written: boolean } {
  const rawSealKey =
    (typeof payload.sealPublicKey === "string" &&
    payload.sealPublicKey.trim() !== ""
      ? payload.sealPublicKey.trim()
      : undefined) ??
    configSealKey ??
    process.env.SCAN_SEAL_PUBLIC_KEY ??
    process.env.LANE_TRANSCRIPT_PUBLIC_KEY;

  if (
    disclosures.length === 0 ||
    rawSealKey === undefined ||
    rawSealKey.trim() === ""
  ) {
    return { file: "", written: false };
  }

  const publicKey = parseSealPublicKey(rawSealKey);
  const sealedPayload = buildSealedDisclosuresPayload(disclosures, {
    generatedAt: new Date(ctx.now?.() ?? Date.now()).toISOString(),
    ...(typeof payload.repository === "string"
      ? { repository: payload.repository }
      : {}),
    ...(typeof payload.workflowRunId === "string"
      ? { workflowRunId: payload.workflowRunId }
      : {}),
  });
  const envelope = sealLanePayload(JSON.stringify(sealedPayload), publicKey);
  const serializedEnvelope = `${JSON.stringify(envelope, null, 2)}\n`;
  const target =
    typeof payload.sealedOutputFile === "string" &&
    payload.sealedOutputFile.trim() !== ""
      ? payload.sealedOutputFile
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "sealed",
          "sealed-architecture-disclosures.v1.json",
        );
  const writtenPath = writeIsolatedOutputFile(
    path.dirname(target),
    path.basename(target),
    serializedEnvelope,
  );
  return { file: writtenPath, written: true };
}

function writeOptionalReportOutputs(
  payload: Readonly<Record<string, unknown>>,
  publicResult: Readonly<Record<string, unknown>>,
  accepted: readonly unknown[],
  cardMarkdown: string,
): void {
  if (
    typeof payload.reportOutputFile === "string" &&
    payload.reportOutputFile.trim() !== ""
  ) {
    writePrettyJsonFile(payload.reportOutputFile, publicResult);
  }
  if (
    typeof payload.proposalsOutputFile === "string" &&
    payload.proposalsOutputFile.trim() !== ""
  ) {
    writePrettyJsonFile(payload.proposalsOutputFile, accepted);
  }
  if (
    typeof payload.summaryOutputFile === "string" &&
    payload.summaryOutputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.summaryOutputFile), { recursive: true });
    writeFileSync(payload.summaryOutputFile, `${cardMarkdown}\n`);
  }
}

function handleFilterArchitectureDisclosures(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const stageCfg = config.stages["architecture-scanning"];
  const collected = collectPartitionOutputs(payload);
  const filtered = dropSecurityDisclosures({
    proposals: collected.proposals,
    gaps: collected.gaps,
  });
  const sealed = writeOptionalSealedEnvelope(
    ctx,
    payload,
    filtered.droppedDisclosures,
    stageCfg?.sealPublicKey,
  );
  const proposalPlan = planArchitectureProposals({
    candidates: filtered.publicProposals,
    existingIssues: readExistingIssues(payload),
    maxOpenIssues:
      typeof payload.maxOpenIssues === "number"
        ? payload.maxOpenIssues
        : stageCfg?.maxOpenIssues,
    maxProposalsPerRun:
      typeof payload.maxProposalsPerRun === "number"
        ? payload.maxProposalsPerRun
        : stageCfg?.maxProposalsPerRun,
    defaultLabels: stageCfg?.labels,
    ...(typeof payload.headSha === "string"
      ? { headSha: payload.headSha }
      : {}),
  });

  const { cardMarkdown, stepSummaryMarkdown } = renderArchitectureSummaryCard({
    status:
      filtered.droppedDisclosures.length > 0 && !sealed.written
        ? "warn"
        : "pass",
    summary: `Filtered ${collected.proposals.length} candidate(s): ${proposalPlan.accepted.length} public proposal(s) queued, ${filtered.droppedDisclosures.length} security disclosure(s) stripped.`,
    accepted: proposalPlan.accepted,
    skippedDuplicatesCount: proposalPlan.skippedDuplicates.length,
    skippedCapacityCount: proposalPlan.skippedCapacityCount,
    droppedSecurityCount: filtered.droppedDisclosures.length,
    ...(sealed.written
      ? { sealedArtifactName: "sealed-architecture-disclosures" }
      : {}),
    telemetryAvailable: payload.telemetryAvailable === true,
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
  });

  const publicResult = {
    publicProposalsCount: proposalPlan.accepted.length,
    acceptedProposals: proposalPlan.accepted,
    skippedDuplicates: proposalPlan.skippedDuplicates,
    skippedCapacityCount: proposalPlan.skippedCapacityCount,
    publicGaps: filtered.publicGaps,
    droppedGapCount: filtered.droppedGapCount,
    droppedProposalCount: filtered.droppedProposalCount,
    droppedSecurityCount: filtered.droppedDisclosures.length,
    sealedEnvelopeWritten: sealed.written,
    harnessProblems: collected.harnessProblems,
  };
  writeOptionalReportOutputs(
    payload,
    publicResult,
    proposalPlan.accepted,
    cardMarkdown,
  );

  return {
    outputs: {
      "public-proposals-count": String(proposalPlan.accepted.length),
      "proposals-json": JSON.stringify(proposalPlan.accepted),
      "dropped-security-count": String(filtered.droppedDisclosures.length),
      "sealed-envelope-file": sealed.file,
      "sealed-envelope-written": String(sealed.written),
      "comment-body": cardMarkdown,
      "harness-problems": String(collected.harnessProblems.length),
      "result-json": JSON.stringify(publicResult),
    },
    summaryMarkdown: stepSummaryMarkdown,
  };
}

export const SCAN_ARCHITECTURE_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["filter-architecture-disclosures", handleFilterArchitectureDisclosures],
];
