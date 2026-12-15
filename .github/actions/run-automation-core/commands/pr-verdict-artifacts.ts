/**
 * Filesystem artifact readers for `reduce-pr-verdicts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  CODEX_ELIGIBLE_FAILURE_CLASSES,
  type PartitionReviewData,
  type PartitionVerdictEntry,
  type SpecArtifactData,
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

interface LegRecord {
  readonly attempt: number;
  readonly failureClass: string;
  readonly fallbackReason: string;
}

/** Reads the lifecycle event `emit-telemetry` appended for a leg. */
function readLegRecord(jsonlPath: string, attempt: number): LegRecord {
  let metadata: Record<string, unknown> = {};
  try {
    for (const line of readFileSync(jsonlPath, "utf8").split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      const { dispatchMetadata } = JSON.parse(line);
      if (dispatchMetadata) metadata = dispatchMetadata;
    }
  } catch {
    metadata = {};
  }
  return {
    attempt,
    failureClass: String(metadata.failureClass ?? "").trim(),
    fallbackReason: String(metadata.fallbackReason ?? "").trim(),
  };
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

  const pickWinningPartitionLeg = (stage: string, id: string) => {
    const escapedStage = stage.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^automation-structured-output-${escapedStage}-p${escapedId}-(fallback|primary|subscription|api-key)-(\\d+)\\.json$`,
      "u",
    );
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
      const leg = match[1] ?? "api-key";
      matches.push({ file, leg, attempt, prio: LEG_PRIORITY[leg] ?? 0 });
    }
    matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    for (const match of matches) {
      try {
        return {
          leg: match.leg,
          data: JSON.parse(
            readFileSync(path.join(outputsDir, match.file), "utf8"),
          ) as PartitionReviewData,
        };
      } catch {}
    }
    return null;
  };

  const pickPartitionFailureClass = (
    stage: string,
    id: string,
  ): string | null => {
    const escapedStage = stage.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^automation-otel-${escapedStage}-p${escapedId}-(fallback|primary)-(\\d+)$`,
      "u",
    );
    const latest: Record<string, LegRecord> = {};
    for (const entry of otelEntries) {
      const match = pattern.exec(entry);
      if (!match) continue;
      const leg = match[1] ?? "";
      const attempt = Number.parseInt(match[2] ?? "0", 10);
      if (attempt > maxAttempt || attempt < (latest[leg]?.attempt ?? 0)) {
        continue;
      }
      latest[leg] = readLegRecord(
        path.join(otelDir, entry, "telemetry.jsonl"),
        attempt,
      );
    }
    if (partitions.length < 2) {
      const current = Object.values(latest).filter(
        (leg) => leg.attempt === maxAttempt,
      );
      return findBlockingClass(current.map((leg) => leg.failureClass)) ?? null;
    }
    return resolvePartitionFailureClass(
      latest.primary,
      latest.fallback,
      maxAttempt,
    );
  };

  const codeVerdictsByPartition: Record<string, PartitionVerdictEntry | null> =
    {};
  const securityVerdictsByPartition: Record<
    string,
    PartitionVerdictEntry | null
  > = {};
  const codePartitionFailureClasses: Record<string, string | null> = {};
  const securityPartitionFailureClasses: Record<string, string | null> = {};

  for (const part of partitions) {
    codeVerdictsByPartition[part.partitionId] = pickWinningPartitionLeg(
      "code-review",
      part.id,
    );
    securityVerdictsByPartition[part.partitionId] = pickWinningPartitionLeg(
      "security-review",
      part.id,
    );
    const codeFc = pickPartitionFailureClass("code-review", part.id);
    if (codeFc !== null) codePartitionFailureClasses[part.partitionId] = codeFc;
    const secFc = pickPartitionFailureClass("security-review", part.id);
    if (secFc !== null) {
      securityPartitionFailureClasses[part.partitionId] = secFc;
    }
  }

  let specArtifactData: SpecArtifactData | null = null;
  const specMatches: { file: string; attempt: number; prio: number }[] = [];
  for (const file of outputFiles) {
    const match =
      /^automation-structured-output-spec-verify-(spec-verify-fallback|spec-verify-primary|spec-verify-subscription|spec-verify)-(\d+)\.json$/u.exec(
        file,
      );
    if (!match) continue;
    const attempt = Number.parseInt(match[2] ?? "0", 10);
    if (attempt > maxAttempt) continue;
    const specLeg = match[1] ?? "spec-verify";
    specMatches.push({
      file,
      attempt,
      prio: SPEC_LEG_PRIORITY[specLeg] ?? 0,
    });
  }
  specMatches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
  for (const match of specMatches) {
    try {
      specArtifactData = JSON.parse(
        readFileSync(path.join(outputsDir, match.file), "utf8"),
      ) as SpecArtifactData;
      break;
    } catch {
      specArtifactData = null;
    }
  }

  return {
    codeVerdictsByPartition,
    securityVerdictsByPartition,
    codePartitionFailureClasses,
    securityPartitionFailureClasses,
    specArtifactData,
  };
}
