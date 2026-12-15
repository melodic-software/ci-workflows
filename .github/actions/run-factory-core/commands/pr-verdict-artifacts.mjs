/**
 * Filesystem artifact readers for `reduce-pr-verdicts`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const LEG_PRIORITY = /** @type {Record<string, number>} */ ({
  fallback: 3,
  subscription: 2,
  "api-key": 1,
});

const SPEC_LEG_PRIORITY = /** @type {Record<string, number>} */ ({
  "spec-verify-fallback": 3,
  "spec-verify-subscription": 2,
  "spec-verify": 1,
});

/** @param {string} jsonlPath @returns {string | null} */
function extractFailureClassFromJsonl(jsonlPath) {
  try {
    const lines = readFileSync(jsonlPath, "utf8").split(/\r?\n/u);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? "").trim();
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.failureClass === "string" &&
        parsed.failureClass.trim() !== ""
      ) {
        return parsed.failureClass.trim();
      }
    }
  } catch {}
  return null;
}

/**
 * Scan structured output and OTLP telemetry directories for shard verdicts,
 * shard failure classes, and `spec-verify` structured artifacts.
 * @param {{
 *   readonly shards: readonly { readonly id: string; readonly shardId: string }[];
 *   readonly outputsDir: string;
 *   readonly otelDir: string;
 *   readonly runAttempt: string;
 * }} params
 */
export function loadPrVerdictArtifacts({
  shards,
  outputsDir,
  otelDir,
  runAttempt,
}) {
  const outputFiles =
    outputsDir && existsSync(outputsDir) ? readdirSync(outputsDir) : [];
  const otelEntries =
    otelDir && existsSync(otelDir) ? readdirSync(otelDir) : [];
  const maxAttempt = Number.parseInt(runAttempt, 10) || Number.MAX_SAFE_INTEGER;

  /** @param {string} lane @param {string} id */
  const pickWinningShardLeg = (lane, id) => {
    const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^factory-structured-output-${escapedLane}-s${escapedId}-(fallback|subscription|api-key)-(\\d+)\\.json$`,
      "u",
    );
    const matches = [];
    for (const file of outputFiles) {
      const m = pattern.exec(file);
      if (!m) continue;
      const attempt = Number.parseInt(m[2] ?? "0", 10);
      if (attempt > maxAttempt) continue;
      const leg = m[1] ?? "api-key";
      matches.push({ file, leg, attempt, prio: LEG_PRIORITY[leg] ?? 0 });
    }
    matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    for (const match of matches) {
      try {
        return {
          leg: match.leg,
          data: JSON.parse(
            readFileSync(path.join(outputsDir, match.file), "utf8"),
          ),
        };
      } catch {}
    }
    return null;
  };

  /** @param {string} lane @param {string} id @returns {string | null} */
  const pickShardFailureClass = (lane, id) => {
    if (otelEntries.length === 0) return null;
    const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
      `^factory-otel-${escapedLane}-s${escapedId}-(fallback|subscription|api-key)-(\\d+)$`,
      "u",
    );
    const matches = [];
    for (const entry of otelEntries) {
      const m = pattern.exec(entry);
      if (!m) continue;
      const attempt = Number.parseInt(m[2] ?? "0", 10);
      if (attempt > maxAttempt) continue;
      const leg = m[1] ?? "api-key";
      matches.push({ entry, attempt, prio: LEG_PRIORITY[leg] ?? 0 });
    }
    matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    /** @type {{ failureClass: string; attempt: number } | null} */
    let winner = null;
    for (const match of matches) {
      if (winner !== null && match.attempt !== winner.attempt) break;
      const candidate = path.join(otelDir, match.entry, "telemetry.jsonl");
      if (!existsSync(candidate)) continue;
      const failureClass = extractFailureClassFromJsonl(candidate);
      if (failureClass === null) continue;
      if (failureClass === "other") return failureClass;
      winner ??= { failureClass, attempt: match.attempt };
    }
    return winner?.failureClass ?? null;
  };

  /** @type {Record<string, { leg: string; data: any } | null>} */
  const codeVerdictsByShard = {};
  /** @type {Record<string, { leg: string; data: any } | null>} */
  const securityVerdictsByShard = {};
  /** @type {Record<string, string | null>} */
  const codeShardFailureClasses = {};
  /** @type {Record<string, string | null>} */
  const securityShardFailureClasses = {};
  for (const s of shards) {
    codeVerdictsByShard[s.shardId] = pickWinningShardLeg("code-review", s.id);
    securityVerdictsByShard[s.shardId] = pickWinningShardLeg(
      "security-review",
      s.id,
    );
    const codeFc = pickShardFailureClass("code-review", s.id);
    if (codeFc !== null) codeShardFailureClasses[s.shardId] = codeFc;
    const secFc = pickShardFailureClass("security-review", s.id);
    if (secFc !== null) securityShardFailureClasses[s.shardId] = secFc;
  }

  let specArtifactData = null;
  const specMatches = [];
  for (const file of outputFiles) {
    const m =
      /^factory-structured-output-spec-verify-(spec-verify-fallback|spec-verify-subscription|spec-verify)-(\d+)\.json$/u.exec(
        file,
      );
    if (!m) continue;
    const attempt = Number.parseInt(m[2] ?? "0", 10);
    if (attempt > maxAttempt) continue;
    const specLeg = m[1] ?? "spec-verify";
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
      );
      break;
    } catch {
      specArtifactData = null;
    }
  }

  return {
    codeVerdictsByShard,
    securityVerdictsByShard,
    codeShardFailureClasses,
    securityShardFailureClasses,
    specArtifactData,
  };
}
