/**
 * Filesystem artifact readers for `reduce-pr-verdicts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_ELIGIBLE_FAILURE_CLASSES,
  evaluateSemanticClassifierGate,
  type JudgedStageKey,
  type PartitionReviewData,
  type PartitionVerdictEntry,
  type SemanticClassifierOutcome,
  type SpecArtifactData,
  type StickyJudgeProvenance,
  sanitizeJudgeProvenance,
} from "#automation-core";
import { toStringArray } from "./pr-verdict-normalize.ts";

const LEG_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  fallback: 3,
  primary: 2,
  subscription: 2,
  "api-key": 1,
});

const SPEC_LEG_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  "spec-verify-fallback": 3,
  "spec-verify-primary": 2,
  "spec-verify-subscription": 2,
  "spec-verify": 1,
});

const CLASSIFIER_LEG_PRIORITY: Readonly<Record<string, number>> = Object.freeze(
  {
    "merge-risk-classifier-fallback": 3,
    "merge-risk-classifier-primary": 2,
    "merge-risk-classifier-subscription": 2,
    "merge-risk-classifier": 1,
  },
);

interface LegRecord {
  readonly attempt: number;
  readonly failureClass: string;
  readonly fallbackReason: string;
  readonly judgeProvenance?: StickyJudgeProvenance | undefined;
}

/** Reads the lifecycle event `emit-telemetry` appended for a leg (`telemetry.jsonl`, falling back to `lifecycle-event.v1.jsonl` when absent). */
function readLegRecordFromDir(
  otelEntryDir: string,
  attempt: number,
): LegRecord {
  const telemetryPath = path.join(otelEntryDir, "telemetry.jsonl");
  const lifecyclePath = path.join(otelEntryDir, "lifecycle-event.v1.jsonl");
  const jsonlPath = existsSync(telemetryPath) ? telemetryPath : lifecyclePath;
  let metadata: Record<string, unknown> = {};
  let judgeProvenance: StickyJudgeProvenance | undefined;
  try {
    for (const line of readFileSync(jsonlPath, "utf8").split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      const { dispatchMetadata } = JSON.parse(line);
      if (dispatchMetadata && typeof dispatchMetadata === "object") {
        metadata = dispatchMetadata as Record<string, unknown>;
        const jp = sanitizeJudgeProvenance(metadata.judgeProvenance);
        if (jp !== undefined) judgeProvenance = jp;
      }
    }
  } catch {
    metadata = {};
    judgeProvenance = undefined;
  }
  return {
    attempt,
    failureClass: String(metadata.failureClass ?? "").trim(),
    fallbackReason: String(metadata.fallbackReason ?? "").trim(),
    ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
  };
}

interface CollectedOtelRecords {
  readonly latestByLeg: Record<string, LegRecord>;
  readonly byLegAttempt: ReadonlyMap<string, LegRecord>;
}

function collectOtelRecords(
  otelEntries: readonly string[],
  otelDir: string,
  maxAttempt: number,
  pattern: RegExp,
): CollectedOtelRecords {
  const latestByLeg: Record<string, LegRecord> = {};
  const byLegAttempt = new Map<string, LegRecord>();
  for (const entry of otelEntries) {
    const match = pattern.exec(entry);
    if (!match) continue;
    const leg = match[1] ?? "";
    const attempt = Number.parseInt(match[2] ?? "0", 10);
    if (attempt > maxAttempt) continue;
    const record = readLegRecordFromDir(path.join(otelDir, entry), attempt);
    byLegAttempt.set(`${leg}#${String(attempt)}`, record);
    if (attempt >= (latestByLeg[leg]?.attempt ?? 0)) {
      latestByLeg[leg] = record;
    }
  }
  return { latestByLeg, byLegAttempt };
}

function readWinningStructuredOutput<T>(
  outputFiles: readonly string[],
  outputsDir: string,
  maxAttempt: number,
  pattern: RegExp,
  priorities: Readonly<Record<string, number>>,
): { readonly leg: string; readonly attempt: number; readonly data: T } | null {
  const matches: {
    file: string;
    leg: string;
    attempt: number;
    prio: number;
  }[] = [];
  for (const file of outputFiles) {
    const match = pattern.exec(file);
    if (!match) continue;
    const attempt = Number.parseInt(match[2] ?? "0", 10);
    if (attempt > maxAttempt) continue;
    const leg = match[1] ?? "";
    matches.push({ file, leg, attempt, prio: priorities[leg] ?? 0 });
  }
  matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
  for (const match of matches) {
    try {
      return {
        leg: match.leg,
        attempt: match.attempt,
        data: JSON.parse(
          readFileSync(path.join(outputsDir, match.file), "utf8"),
        ) as T,
      };
    } catch {}
  }
  return null;
}

function findBlockingClass(classes: readonly string[]): string | undefined {
  return classes.find(
    (name) => name !== "" && !CODEX_ELIGIBLE_FAILURE_CLASSES.has(name),
  );
}

/**
 * The class that decides for a partition: any class that isn't a quota stop wins, and a quota
 * class counts only when every leg that should have run left a record of one. A fallback leg that
 * failed always runs again, so its record must come from this attempt.
 */
function resolvePartitionFailureClass(
  primary: LegRecord | undefined,
  latestFallback: LegRecord | undefined,
  runAttempt: number,
): string | null {
  const fallback =
    latestFallback?.attempt === runAttempt ? latestFallback : undefined;
  const classes = [primary, fallback].flatMap((leg) =>
    leg ? [leg.failureClass] : [],
  );
  const blocking = findBlockingClass(classes);
  if (blocking !== undefined) return blocking;
  const complete =
    fallback !== undefined &&
    (primary !== undefined || fallback.fallbackReason === "no-key") &&
    !classes.includes("");
  return complete ? fallback.failureClass : null;
}

export interface PartitionArtifactSpec {
  readonly id: string;
  readonly partitionId: string;
}

export function readPartitionSummary(
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (
    payload.partitionSummaryFile &&
    existsSync(String(payload.partitionSummaryFile))
  ) {
    return JSON.parse(
      readFileSync(String(payload.partitionSummaryFile), "utf8"),
    ) as Record<string, unknown>;
  }
  return payload.partitionSummary &&
    typeof payload.partitionSummary === "object" &&
    !Array.isArray(payload.partitionSummary)
    ? (payload.partitionSummary as Record<string, unknown>)
    : { partitions: [], coverage_mode: "full" };
}

export function listPartitions(summary: Readonly<Record<string, unknown>>) {
  const entries = Array.isArray(summary.partitions) ? summary.partitions : [];
  return entries.map((entry) => {
    const rec = (entry ?? {}) as Record<string, unknown>;
    return {
      id: String(rec.id ?? ""),
      partitionId: String(rec.partitionId ?? `p${String(rec.id ?? "")}`),
      ...(Array.isArray(rec.requiredFilesReviewed)
        ? { requiredFilesReviewed: toStringArray(rec.requiredFilesReviewed) }
        : {}),
    };
  });
}

export interface LoadedPrVerdictArtifacts {
  readonly codeVerdictsByPartition: Record<
    string,
    PartitionVerdictEntry | null
  >;
  readonly securityVerdictsByPartition: Record<
    string,
    PartitionVerdictEntry | null
  >;
  readonly codePartitionFailureClasses: Record<string, string | null>;
  readonly securityPartitionFailureClasses: Record<string, string | null>;
  readonly specArtifactData: SpecArtifactData | null;
  readonly classifierArtifactData?: unknown;
  readonly judgeProvenanceByStage?:
    | Partial<Record<JudgedStageKey, StickyJudgeProvenance>>
    | undefined;
}

export function loadPrVerdictArtifacts(params: {
  readonly partitions: readonly PartitionArtifactSpec[];
  readonly outputsDir: string;
  readonly otelDir: string;
  readonly runAttempt: string;
}): LoadedPrVerdictArtifacts {
  const { partitions, outputsDir, otelDir, runAttempt } = params;
  const outputFiles =
    outputsDir && existsSync(outputsDir) ? readdirSync(outputsDir) : [];
  const otelEntries =
    otelDir && existsSync(otelDir) ? readdirSync(otelDir) : [];
  const maxAttempt = Number.parseInt(runAttempt, 10) || Number.MAX_SAFE_INTEGER;

  const escapeRegex = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const judgeProvenanceByStage: Partial<
    Record<JudgedStageKey, StickyJudgeProvenance>
  > = {};

  const loadPartitionStage = (stage: "code-review" | "security-review") => {
    const escapedStage = escapeRegex(stage);
    const verdicts: Record<string, PartitionVerdictEntry | null> = {};
    const failureClasses: Record<string, string | null> = {};
    for (const part of partitions) {
      const escapedId = escapeRegex(part.id);
      const picked = readWinningStructuredOutput<PartitionReviewData>(
        outputFiles,
        outputsDir,
        maxAttempt,
        new RegExp(
          `^automation-structured-output-${escapedStage}-p${escapedId}-(fallback|primary|subscription|api-key)-(\\d+)\\.json$`,
          "u",
        ),
        LEG_PRIORITY,
      );
      verdicts[part.partitionId] = picked
        ? { leg: picked.leg, data: picked.data }
        : null;
      const otel = collectOtelRecords(
        otelEntries,
        otelDir,
        maxAttempt,
        new RegExp(
          `^automation-otel-${escapedStage}-p${escapedId}-(fallback|primary|subscription|api-key)-(\\d+)$`,
          "u",
        ),
      );
      const { primary, fallback } = otel.latestByLeg;
      const fc =
        partitions.length < 2
          ? (findBlockingClass(
              [primary, fallback].flatMap((leg) =>
                leg ? [leg.failureClass] : [],
              ),
            ) ?? null)
          : resolvePartitionFailureClass(primary, fallback, maxAttempt);
      if (fc !== null) failureClasses[part.partitionId] = fc;
      if (
        picked?.leg &&
        picked.attempt > 0 &&
        judgeProvenanceByStage[stage] === undefined
      ) {
        const jp = otel.byLegAttempt.get(
          `${picked.leg}#${String(picked.attempt)}`,
        )?.judgeProvenance;
        if (jp !== undefined) judgeProvenanceByStage[stage] = jp;
      }
    }
    return { verdicts, failureClasses };
  };

  const code = loadPartitionStage("code-review");
  const security = loadPartitionStage("security-review");

  const specPicked = readWinningStructuredOutput<SpecArtifactData>(
    outputFiles,
    outputsDir,
    maxAttempt,
    /^automation-structured-output-spec-verify-(spec-verify-fallback|spec-verify-primary|spec-verify-subscription|spec-verify)-(\d+)\.json$/u,
    SPEC_LEG_PRIORITY,
  );
  const specArtifactData = specPicked?.data ?? null;
  if (specPicked?.leg && specPicked.attempt > 0) {
    const specOtel = collectOtelRecords(
      otelEntries,
      otelDir,
      maxAttempt,
      /^automation-otel-spec-verify-(spec-verify-fallback|spec-verify-primary|spec-verify-subscription|spec-verify)-(\d+)$/u,
    );
    const specJp = specOtel.byLegAttempt.get(
      `${specPicked.leg}#${String(specPicked.attempt)}`,
    )?.judgeProvenance;
    if (specJp !== undefined) judgeProvenanceByStage["spec-verify"] = specJp;
  }

  const classifierPicked = readWinningStructuredOutput<unknown>(
    outputFiles,
    outputsDir,
    maxAttempt,
    /^automation-structured-output-merge-risk-classifier-(merge-risk-classifier-fallback|merge-risk-classifier-primary|merge-risk-classifier-subscription|merge-risk-classifier)-(\d+)\.json$/u,
    CLASSIFIER_LEG_PRIORITY,
  );

  return {
    codeVerdictsByPartition: code.verdicts,
    securityVerdictsByPartition: security.verdicts,
    codePartitionFailureClasses: code.failureClasses,
    securityPartitionFailureClasses: security.failureClasses,
    specArtifactData,
    classifierArtifactData: classifierPicked?.data ?? null,
    ...(Object.keys(judgeProvenanceByStage).length > 0
      ? { judgeProvenanceByStage }
      : {}),
  };
}

export function resolveSemanticClassifierOutcomeFromPayload(
  payload: Readonly<Record<string, unknown>>,
  headSha: string,
  classifierArtifactData: unknown,
): SemanticClassifierOutcome | undefined {
  if (payload.semanticClassifierOutcome !== undefined) {
    return payload.semanticClassifierOutcome as SemanticClassifierOutcome;
  }
  const raw =
    payload.semanticClassifier &&
    typeof payload.semanticClassifier === "object" &&
    !Array.isArray(payload.semanticClassifier)
      ? (payload.semanticClassifier as Record<string, unknown>)
      : null;
  if (!raw?.run) return undefined;
  return evaluateSemanticClassifierGate({
    mode:
      raw.mode === "off" || raw.mode === "enforcing" ? raw.mode : "advisory",
    expectedHeadSha: headSha,
    rawOutput: classifierArtifactData,
    policySelfEdit: Boolean(raw.policySelfEdit),
    breakGlassEligible: Boolean(raw.breakGlassEligible),
  });
}
