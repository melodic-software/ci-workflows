import type { MergeRiskAssessment } from "#shared/kernel/index.ts";

import { scoreMergeRisk } from "./merge-risk.ts";
import { matchHoldPathFloor } from "./merge-risk-patterns.ts";
import {
  PREVIEW_MERGE_RISK_USAGE,
  type PreviewMergeRiskOptions,
  parsePreviewMergeRiskArgs,
} from "./preview-merge-risk-args.ts";

export { PREVIEW_MERGE_RISK_USAGE, type PreviewMergeRiskOptions, parsePreviewMergeRiskArgs };

export const DEFAULT_PREVIEW_ESCALATE_ON: readonly string[] = Object.freeze([
  "security-path",
  "billing",
]);

export const DEFAULT_AUTOMATION_CONFIG_CANDIDATES: readonly string[] = Object.freeze([
  "automation.json",
  ".github/automation.json",
]);

export const PREVIEW_EXIT_OK = 0;
export const PREVIEW_EXIT_ERROR = 1;
export const PREVIEW_EXIT_HOLD = 2;

export interface PreviewChangedFile {
  readonly filename: string;
  readonly oldFilename?: string | undefined;
  readonly status?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
}

export interface PreviewMergeRiskConfig {
  readonly mergeRiskEnabled: boolean;
  readonly escalateOn: readonly string[];
  readonly configSource: string | null;
}

export interface PreviewMergeRiskAdapters {
  readonly readGitDiffZ: (params: {
    readonly repoDir: string;
    readonly baseRef?: string | undefined;
    readonly staged: boolean;
  }) => string;
  readonly readTextFile: (filePath: string) => string | null;
  readonly joinPath: (...segments: string[]) => string;
}

export interface MergeRiskPreviewResult {
  readonly assessment: MergeRiskAssessment;
  readonly changedFiles: readonly PreviewChangedFile[];
  readonly holdPathFloorMatches: readonly string[];
  readonly willHold: boolean;
  readonly escalateOn: readonly string[];
  readonly mergeRiskEnabled: boolean;
  readonly configSource: string | null;
  readonly mode: "files" | "base" | "staged";
  readonly baseRef?: string | undefined;
}

interface RawEntry {
  readonly status: string;
  readonly filename: string;
  readonly oldFilename?: string | undefined;
}

function consumeRawToken(tokens: readonly string[], index: number, out: RawEntry[]): number {
  const token = tokens[index] ?? "";
  const status = token.slice(token.lastIndexOf(" ") + 1).trim();
  if (status.startsWith("R") || status.startsWith("C")) {
    const oldFilename = tokens[index + 1] ?? "";
    const filename = tokens[index + 2] ?? "";
    if (filename !== "") out.push({ status, filename, oldFilename: oldFilename || undefined });
    return index + 3;
  }
  const filename = tokens[index + 1] ?? "";
  if (filename !== "") out.push({ status, filename });
  return index + 2;
}

function parseStatCount(raw: string | undefined): number {
  if (!raw || raw === "-") return 0;
  return Number.parseInt(raw, 10) || 0;
}

function consumeNumstatToken(
  tokens: readonly string[],
  index: number,
  stats: Map<string, { additions: number; deletions: number }>,
): number {
  const tabParts = (tokens[index] ?? "").split("\t");
  if (tabParts.length < 3) return index + 1;
  const additions = parseStatCount(tabParts[0]);
  const deletions = parseStatCount(tabParts[1]);
  const inlinePath = tabParts.slice(2).join("\t");
  if (inlinePath === "") {
    const newPath = tokens[index + 2] ?? "";
    if (newPath !== "") stats.set(newPath, { additions, deletions });
    return index + 3;
  }
  stats.set(inlinePath, { additions, deletions });
  return index + 1;
}

export function parseGitDiffRawNumstatZ(rawOutput: string): readonly PreviewChangedFile[] {
  if (rawOutput === "") return Object.freeze([]);
  const tokens = rawOutput.split("\0");
  const rawEntries: RawEntry[] = [];
  const stats = new Map<string, { additions: number; deletions: number }>();

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "") {
      index += 1;
    } else if (token.startsWith(":")) {
      index = consumeRawToken(tokens, index, rawEntries);
    } else {
      index = consumeNumstatToken(tokens, index, stats);
    }
  }

  return Object.freeze(
    rawEntries.map((entry) => {
      const s = stats.get(entry.filename) ?? { additions: 0, deletions: 0 };
      return Object.freeze({
        filename: entry.filename,
        ...(entry.oldFilename === undefined ? {} : { oldFilename: entry.oldFilename }),
        status: entry.status,
        additions: s.additions,
        deletions: s.deletions,
        changes: s.additions + s.deletions,
      });
    }),
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractMergeRiskConfigFromJson(
  rawJson: string,
  configSource: string,
): PreviewMergeRiskConfig {
  const root = asRecord(JSON.parse(rawJson) as unknown);
  const stages = asRecord(root?.stages);
  const mergeRiskStage = asRecord(stages?.["merge-risk"] ?? stages?.mergeRisk);
  const mergeRiskEnabled =
    typeof mergeRiskStage?.enabled === "boolean" ? mergeRiskStage.enabled : true;
  const rawEscalateOn = mergeRiskStage?.escalateOn;
  const escalateOn =
    Array.isArray(rawEscalateOn) && rawEscalateOn.length > 0
      ? Object.freeze(
          rawEscalateOn
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean),
        )
      : DEFAULT_PREVIEW_ESCALATE_ON;

  return Object.freeze({
    mergeRiskEnabled,
    escalateOn: escalateOn.length > 0 ? escalateOn : DEFAULT_PREVIEW_ESCALATE_ON,
    configSource,
  });
}

function loadPreviewMergeRiskConfig(
  options: PreviewMergeRiskOptions,
  adapters: PreviewMergeRiskAdapters,
): PreviewMergeRiskConfig {
  if (options.configPath) {
    const raw = adapters.readTextFile(options.configPath);
    if (raw === null) {
      throw new Error(`Config file not found: ${options.configPath}`);
    }
    const loaded = extractMergeRiskConfigFromJson(raw, options.configPath);
    return options.escalateOnOverride === undefined
      ? loaded
      : Object.freeze({ ...loaded, escalateOn: options.escalateOnOverride });
  }

  const candidates = DEFAULT_AUTOMATION_CONFIG_CANDIDATES.map((rel) =>
    adapters.joinPath(options.repoDir, rel),
  );
  for (const candidate of candidates) {
    const raw = adapters.readTextFile(candidate);
    if (raw === null) continue;
    const loaded = extractMergeRiskConfigFromJson(raw, candidate);
    return options.escalateOnOverride === undefined
      ? loaded
      : Object.freeze({ ...loaded, escalateOn: options.escalateOnOverride });
  }

  return Object.freeze({
    mergeRiskEnabled: true,
    escalateOn: options.escalateOnOverride ?? DEFAULT_PREVIEW_ESCALATE_ON,
    configSource: null,
  });
}

function collectHoldFloorCandidates(files: readonly PreviewChangedFile[]): readonly string[] {
  const candidates: string[] = [];
  for (const file of files) {
    candidates.push(file.filename);
    if (!/^c/iu.test(String(file.status ?? "").trim()) && file.oldFilename) {
      candidates.push(file.oldFilename);
    }
  }
  return candidates;
}

function normalizeExplicitRepoPath(rawPath: string): string {
  const slashed = rawPath.replace(/\\/gu, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:\//u.test(slashed)) {
    throw new Error(`Explicit path must be repository-relative (got "${rawPath}")`);
  }
  const stripped = slashed.replace(/^(?:\.\/)+/u, "");
  const segments = stripped.split("/");
  if (
    stripped === "" ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid repository-relative path "${rawPath}"`);
  }
  return stripped;
}

export function runPreviewMergeRisk(
  options: PreviewMergeRiskOptions,
  adapters: PreviewMergeRiskAdapters,
): MergeRiskPreviewResult {
  const config = loadPreviewMergeRiskConfig(options, adapters);
  const mode: MergeRiskPreviewResult["mode"] =
    options.files.length > 0 ? "files" : options.staged ? "staged" : "base";
  const effectiveBaseRef = mode === "base" ? (options.baseRef ?? "origin/main") : undefined;

  const changedFiles: readonly PreviewChangedFile[] =
    mode === "files"
      ? Object.freeze(
          options.files.map((filename) =>
            Object.freeze({
              filename: normalizeExplicitRepoPath(filename),
              additions: 0,
              deletions: 0,
              changes: 0,
            }),
          ),
        )
      : parseGitDiffRawNumstatZ(
          adapters.readGitDiffZ({
            repoDir: options.repoDir,
            baseRef: effectiveBaseRef,
            staged: mode === "staged",
          }),
        );

  const assessment = scoreMergeRisk({
    files: changedFiles,
    escalateOn: config.escalateOn,
    mergeRiskEnabled: config.mergeRiskEnabled,
  });
  const holdPathFloorMatches = matchHoldPathFloor(collectHoldFloorCandidates(changedFiles));

  return Object.freeze({
    assessment,
    changedFiles,
    holdPathFloorMatches,
    willHold: assessment.escalateToLlm,
    escalateOn: config.escalateOn,
    mergeRiskEnabled: config.mergeRiskEnabled,
    configSource: config.configSource,
    mode,
    ...(effectiveBaseRef === undefined ? {} : { baseRef: effectiveBaseRef }),
  });
}

export function formatMergeRiskPreviewText(
  result: MergeRiskPreviewResult,
  policySummary?: string,
): string {
  const lines: string[] = [
    `merge-risk preview: tier=${result.assessment.tier} score=${result.assessment.score}/100 hold=${String(result.willHold)} files=${result.assessment.filesAnalyzed} lines=${result.assessment.totalChangedLines}`,
  ];
  if (policySummary) lines.push(policySummary);
  if (result.holdPathFloorMatches.length > 0) {
    lines.push(`HOLD_PATH_FLOOR: ${result.holdPathFloorMatches.join(", ")}`);
  }
  for (const signal of result.assessment.signals) {
    const paths = signal.matchedPaths.length > 0 ? ` (${signal.matchedPaths.join(", ")})` : "";
    lines.push(`signal [${signal.id}] +${signal.weight}: ${signal.reason}${paths}`);
  }
  if (result.assessment.escalationReasons.length > 0) {
    lines.push(`escalation: ${result.assessment.escalationReasons.join("; ")}`);
  }
  return lines.join("\n");
}
