import { readFileSync } from "node:fs";

import { redactShortAndSensitiveTokens } from "#automation-core/runtime";
import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";

import { linesToMessages, startCountsOf } from "../report-lane-outcome/classify.cjs";

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/iu;

export const trimmed = (value) => (value || "").trim();

export const parseList = (raw) =>
  (raw || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

export function parseInteger(raw) {
  const value = Number.parseInt(raw || "", 10);
  return Number.isFinite(value) ? value : null;
}

export function assignPresent(payload, values) {
  for (const [prop, value] of Object.entries(values)) {
    if (value !== null && value !== undefined) payload[prop] = value;
  }
}

export function readJudgeProvenanceFromRunResult(env) {
  const filePath = String(env.AUTOMATION_RUN_RESULT_FILE || env.LANE_RUN_RESULT_FILE || "").trim();
  if (filePath === "") return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const jp = parsed?.judgeProvenance;
    if (!jp || typeof jp !== "object" || Array.isArray(jp)) return undefined;
    const catalogSha = typeof jp.catalogSha === "string" ? jp.catalogSha.trim() : "";
    const rubricHash = typeof jp.rubricHash === "string" ? jp.rubricHash.trim() : "";
    const rawModel = typeof jp.resolvedModelId === "string" ? jp.resolvedModelId : "";
    if (!HEX_SHA_RE.test(catalogSha) || !HEX_SHA_RE.test(rubricHash)) {
      return undefined;
    }
    const resolvedModelId = redactShortAndSensitiveTokens(rawModel.replace(/\p{Cc}+/gu, " "))
      .trim()
      .slice(0, 120);
    if (resolvedModelId === "") return undefined;
    return {
      catalogSha: catalogSha.toLowerCase(),
      resolvedModelId,
      rubricHash: rubricHash.toLowerCase(),
    };
  } catch {
    return undefined;
  }
}

export function readStartCounts(env) {
  const filePath = trimmed(env.LANE_MESSAGES_FILE);
  if (filePath === "") return {};
  try {
    return startCountsOf(linesToMessages(readFileSync(filePath, "utf8")));
  } catch {
    return {};
  }
}

export function parseHarnessProblemsJson(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return undefined;
    const rawStrings = parsed.filter((item) => typeof item === "string");
    return sanitizeTelemetryHarnessProblems(rawStrings);
  } catch {
    return undefined;
  }
}

export function parseNonNegInt(raw) {
  const trimmed = (raw || "").trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) ? value : null;
}

export function parseNonNegNumber(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function assignTrimmed(payload, env, pairs) {
  for (const [envKey, prop] of pairs) {
    const val = (env[envKey] || "").trim();
    if (val) payload[prop] = val;
  }
}
