import { existsSync, readFileSync } from "node:fs";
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
import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";
import { readTextNames } from "#automation-core/text-rules";

import { asRecord } from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonBlankString, readCardProvenance, writeTextFile } from "./payload.ts";
import { legPriority } from "./pr-verdict-artifacts.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
  writePrettyJsonFile,
} from "./shared.ts";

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
    const prio = legPriority(leg);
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

type PartitionInput = { readonly data: unknown; readonly partition?: string };
function readPartitionFiles(payload: Readonly<Record<string, unknown>>): PartitionInput[] {
  const inputs: PartitionInput[] = [];
  const outputsDir = nonBlankString(payload.structuredOutputsDir)?.trim();
  if (outputsDir !== undefined) {
    const winningFiles = selectWinningPartitionFiles(collectJsonFiles(outputsDir));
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
      ...(typeof payload.partition === "string" ? { partition: payload.partition } : {}),
    });
  }
  if (Array.isArray(payload.structuredOutputFiles)) {
    for (const fileEntry of payload.structuredOutputFiles) {
      if (typeof fileEntry === "string" && existsSync(fileEntry)) {
        inputs.push({ data: JSON.parse(readFileSync(fileEntry, "utf8")) });
      }
    }
  }
  return inputs;
}

function readInlinePartitions(payload: Readonly<Record<string, unknown>>): PartitionInput[] {
  const inputs: PartitionInput[] = [];
  if (payload.scanOutput !== undefined) {
    inputs.push({ data: payload.scanOutput });
  }
  if (Array.isArray(payload.partitionOutputs)) {
    for (const part of payload.partitionOutputs) {
      const rec = asRecord(part);
      if (rec !== null) {
        inputs.push({
          data: rec.output ?? rec,
          ...(typeof rec.partition === "string" ? { partition: rec.partition } : {}),
        });
      }
    }
  }

  return inputs;
}

function collectPartitionOutputs(payload: Readonly<Record<string, unknown>>): {
  readonly proposals: readonly ArchitectureProposalCandidate[];
  readonly gaps: readonly string[];
  readonly harnessProblems: readonly string[];
} {
  const proposals: ArchitectureProposalCandidate[] = [];
  const gaps: string[] = [];
  const harnessProblems: string[] = [];
  const inputs = [...readPartitionFiles(payload), ...readInlinePartitions(payload)];
  for (const entry of inputs) {
    const normalized = normalizeArchitectureScanOutput(entry.data, entry.partition);
    proposals.push(...normalized.proposals);
    gaps.push(...normalized.gaps);
    harnessProblems.push(...normalized.harnessProblems);
  }
  return { proposals, gaps, harnessProblems };
}

function issueLabelName(item: unknown): string {
  if (typeof item === "string") return item;
  const name = asRecord(item)?.name;
  return typeof name === "string" ? name : "";
}

function readIssueList(payload: Readonly<Record<string, unknown>>): unknown {
  return typeof payload.existingIssuesFile === "string" &&
    payload.existingIssuesFile.trim() !== "" &&
    existsSync(payload.existingIssuesFile)
    ? (JSON.parse(readFileSync(payload.existingIssuesFile, "utf8")) as unknown)
    : payload.existingIssues;
}

function readExistingIssues(
  payload: Readonly<Record<string, unknown>>,
): readonly ExistingArchitectureIssue[] {
  const rawList = readIssueList(payload);

  if (!Array.isArray(rawList)) return [];
  const issues: ExistingArchitectureIssue[] = [];
  for (const entry of rawList) {
    const rec = asRecord(entry);
    if (typeof rec?.number !== "number" || typeof rec.title !== "string") {
      continue;
    }
    const labels = Array.isArray(rec.labels)
      ? rec.labels.map(issueLabelName).filter((name) => name !== "")
      : undefined;
    issues.push({
      number: rec.number,
      title: rec.title,
      state: typeof rec.state === "string" ? rec.state : "open",
      ...(typeof rec.body === "string" ? { body: rec.body } : {}),
      ...(labels && labels.length > 0 ? { labels } : {}),
      authorTrusted: typeof rec.authorTrusted === "boolean" && rec.authorTrusted,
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
    nonBlankString(payload.sealPublicKey)?.trim() ??
    configSealKey ??
    process.env.LANE_TRANSCRIPT_PUBLIC_KEY;

  if (disclosures.length === 0 || rawSealKey === undefined || rawSealKey.trim() === "") {
    return { file: "", written: false };
  }

  const publicKey = parseSealPublicKey(rawSealKey);
  const sealedPayload = buildSealedDisclosuresPayload(disclosures, {
    generatedAt: new Date(ctx.now?.() ?? Date.now()).toISOString(),
    ...(typeof payload.repository === "string" ? { repository: payload.repository } : {}),
    ...(typeof payload.workflowRunId === "string" ? { workflowRunId: payload.workflowRunId } : {}),
  });
  const envelope = sealLanePayload(JSON.stringify(sealedPayload), publicKey);
  const serializedEnvelope = `${JSON.stringify(envelope, null, 2)}\n`;
  const target =
    nonBlankString(payload.sealedOutputFile) ??
    path.join(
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
  const reportFile = nonBlankString(payload.reportOutputFile);
  if (reportFile !== undefined) writePrettyJsonFile(reportFile, publicResult);
  const proposalsFile = nonBlankString(payload.proposalsOutputFile);
  if (proposalsFile !== undefined) writePrettyJsonFile(proposalsFile, accepted);
  const summaryFile = nonBlankString(payload.summaryOutputFile);
  if (summaryFile !== undefined) {
    writeTextFile(summaryFile, `${cardMarkdown}\n`);
  }
}

function handleFilterArchitectureDisclosures(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const stageCfg = config.stages["architecture-scanning"];
  const collected = collectPartitionOutputs(payload);
  const filtered = dropSecurityDisclosures({
    proposals: collected.proposals,
    gaps: collected.gaps,
  });
  const filteredProblems = dropSecurityDisclosures({
    proposals: [],
    gaps: collected.harnessProblems,
  });
  const allDroppedDisclosures = [
    ...filtered.droppedDisclosures,
    ...filteredProblems.droppedDisclosures,
  ];
  const sealed = writeOptionalSealedEnvelope(
    ctx,
    payload,
    allDroppedDisclosures,
    stageCfg?.sealPublicKey,
  );
  const proposalPlan = planArchitectureProposals({
    issueRules: readTextNames(process.env.STANDARDS_DIR).issue,
    candidates: filtered.publicProposals,
    existingIssues: readExistingIssues(payload),
    maxOpenIssues:
      typeof payload.maxOpenIssues === "number" ? payload.maxOpenIssues : stageCfg?.maxOpenIssues,
    maxProposalsPerRun:
      typeof payload.maxProposalsPerRun === "number"
        ? payload.maxProposalsPerRun
        : stageCfg?.maxProposalsPerRun,
    defaultLabels: stageCfg?.labels,
    ...(typeof payload.headSha === "string" ? { headSha: payload.headSha } : {}),
  });

  const { cardMarkdown, stepSummaryMarkdown } = renderArchitectureSummaryCard({
    status: allDroppedDisclosures.length > 0 && !sealed.written ? "warn" : "pass",
    summary: `Filtered ${collected.proposals.length} candidate(s): ${proposalPlan.accepted.length} public proposal(s) queued, ${allDroppedDisclosures.length} security disclosure(s) stripped.`,
    accepted: proposalPlan.accepted,
    skippedDuplicatesCount: proposalPlan.skippedDuplicates.length,
    skippedCapacityCount: proposalPlan.skippedCapacityCount,
    droppedSecurityCount: allDroppedDisclosures.length,
    ...(sealed.written ? { sealedArtifactName: "sealed-architecture-disclosures" } : {}),
    telemetryAvailable: payload.telemetryAvailable === true,
    ...readCardProvenance(payload),
  });

  const publicResult = {
    publicProposalsCount: proposalPlan.accepted.length,
    acceptedProposals: proposalPlan.accepted,
    skippedDuplicates: proposalPlan.skippedDuplicates,
    skippedCapacityCount: proposalPlan.skippedCapacityCount,
    publicGaps: filtered.publicGaps,
    droppedGapCount: filtered.droppedGapCount,
    droppedProposalCount: filtered.droppedProposalCount,
    droppedSecurityCount: allDroppedDisclosures.length,
    sealedEnvelopeWritten: sealed.written,
    harnessProblems: filteredProblems.publicGaps,
  };
  writeOptionalReportOutputs(payload, publicResult, proposalPlan.accepted, cardMarkdown);

  const telemetryProblems = sanitizeTelemetryHarnessProblems(filteredProblems.publicGaps) ?? [];
  return {
    outputs: {
      "proposals-json": JSON.stringify(proposalPlan.accepted),
      "sealed-envelope-file": sealed.file,
      "sealed-envelope-written": String(sealed.written),
      "comment-body": cardMarkdown,
      "harness-problems": String(collected.harnessProblems.length),
      "harness-problems-json": JSON.stringify(telemetryProblems),
      "result-json": JSON.stringify(publicResult),
    },
    summaryMarkdown: stepSummaryMarkdown,
  };
}

export const SCAN_ARCHITECTURE_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["filter-architecture-disclosures", handleFilterArchitectureDisclosures]];
