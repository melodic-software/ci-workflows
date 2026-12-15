/**
 * Filesystem artifact readers for `reduce-pr-verdicts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type {
  PartitionReviewData,
  PartitionVerdictEntry,
  SpecArtifactData,
} from "#automation-core";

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

function extractFailureClassFromJsonl(jsonlPath: string): string | null {
  try {
    const lines = readFileSync(jsonlPath, "utf8").split(/\r?\n/u);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? "").trim();
      if (!line) continue;
      const parsed = JSON.parse(line) as {
        readonly failureClass?: unknown;
      } | null;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.failureClass === "string" &&
        parsed.failureClass.trim() !== ""
      ) {
        return parsed.failureClass.trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

export interface PartitionArtifactSpec {
  readonly id: string;
  readonly partitionId: string;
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
    if (otelEntries.length === 0) return null;
    const escapedStage = stage.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^automation-otel-${escapedStage}-p${escapedId}-(fallback|primary|subscription|api-key)-(\\d+)$`,
      "u",
    );
    const matches: { entry: string; attempt: number; prio: number }[] = [];
    for (const entry of otelEntries) {
      const match = pattern.exec(entry);
      if (!match) continue;
      const attempt = Number.parseInt(match[2] ?? "0", 10);
      if (attempt > maxAttempt) continue;
      const leg = match[1] ?? "api-key";
      matches.push({ entry, attempt, prio: LEG_PRIORITY[leg] ?? 0 });
    }
    matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    let winner: { failureClass: string; attempt: number } | null = null;
    for (const match of matches) {
      if (winner !== null && match.attempt !== winner.attempt) break;
      const candidate = path.join(otelDir, match.entry, "telemetry.jsonl");
      if (!existsSync(candidate)) continue;
      const failureClass = extractFailureClassFromJsonl(candidate);
      if (failureClass === null) continue;
      if (failureClass === "schema-invalid") return failureClass;
      winner ??= { failureClass, attempt: match.attempt };
    }
    return winner?.failureClass ?? null;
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
