/**
 * Decoupled per-repository `automation.json` convention adapter for `slices/daemon`.
 * Reads each repository's `automation.json` via ETag-cached GitHub API calls and
 * summarizes enabled stages, work admission caps, default harness, and configured reviewers.
 */

import {
  DEFAULT_CONFIG_PATH,
  loadConfig,
  type ResolvedAutomationConfig,
} from "@melodic-software/automation-core/config";
import type {
  MonitoredRepoConfig,
  RepoConventionSummary,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import { slimRepoContents } from "./github-payload-slim.ts";

const REVIEW_STAGE_NAMES = new Set([
  "code-review",
  "security-review",
  "merge-risk",
  "spec-verify",
  "bugbot-triage",
]);

export interface RepoConfigResult {
  readonly summary: RepoConventionSummary;
  readonly rawConfig: Record<string, unknown> | null;
  readonly resolvedConfig: ResolvedAutomationConfig | null;
}

export interface RepoConfigProvider {
  readonly loadRepoConfig: (
    target: MonitoredRepoConfig,
  ) => Promise<RepoConfigResult>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractExplicitReviewers(
  raw: Record<string, unknown> | null,
): string[] {
  if (!raw) return [];
  const reviewersRec = asRecord(raw.reviewers);
  const rawReviewers = Array.isArray(raw.reviewers)
    ? raw.reviewers
    : Array.isArray(reviewersRec?.trustedBots)
      ? reviewersRec.trustedBots
      : [];
  return rawReviewers
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function deriveReviewersFromResolved(
  resolved: ResolvedAutomationConfig,
  raw: Record<string, unknown> | null,
): readonly string[] {
  const reviewers = new Set<string>([
    ...resolved.reviewers.trustedBots,
    ...extractExplicitReviewers(raw),
  ]);
  const ordered = [
    ...resolved.pipeline.stageOrder,
    ...Object.keys(resolved.stages),
  ];
  const seen = new Set<string>();
  for (const stage of ordered) {
    if (seen.has(stage) || !REVIEW_STAGE_NAMES.has(stage)) continue;
    seen.add(stage);
    const toggle = resolved.stages[stage];
    if (toggle && !toggle.enabled) continue;
    const execStage = resolved.execution.stages[stage];
    if (execStage && !execStage.enabled) continue;
    const provider =
      execStage?.mode === "deterministic"
        ? "deterministic"
        : (execStage?.provider ??
          execStage?.harness ??
          resolved.execution.defaultHarness);
    const suffix = execStage?.model
      ? `${provider}/${execStage.model}`
      : provider;
    reviewers.add(`${stage}:${suffix}`);
  }
  return Object.freeze([...reviewers]);
}

function extractLenientSummary(
  repository: string,
  raw: Record<string, unknown> | null,
  configError: string,
): RepoConventionSummary {
  const stagesObj = asRecord(raw?.stages) ?? {};
  const enabledStages: string[] = [];
  const disabledStages: string[] = [];
  for (const [stage, val] of Object.entries(stagesObj)) {
    const rec = asRecord(val);
    if (typeof rec?.enabled === "boolean") {
      if (rec.enabled) enabledStages.push(stage);
      else disabledStages.push(stage);
    }
  }
  const workAdmission = asRecord(raw?.workAdmission);
  const execution = asRecord(raw?.execution);
  const pipeline = asRecord(raw?.pipeline);
  const compute = asRecord(raw?.compute);
  const defaultAdapter =
    typeof execution?.defaultHarness === "string"
      ? execution.defaultHarness
      : "unknown";
  const reviewers = new Set<string>(extractExplicitReviewers(raw));
  const execStages = asRecord(execution?.stages) ?? {};
  for (const stage of enabledStages) {
    if (!REVIEW_STAGE_NAMES.has(stage)) continue;
    const execStage = asRecord(execStages[stage]);
    const adapter =
      typeof execStage?.provider === "string"
        ? execStage.provider
        : typeof execStage?.harness === "string"
          ? execStage.harness
          : defaultAdapter;
    reviewers.add(`${stage}:${adapter}`);
  }

  return Object.freeze({
    repository,
    hasAutomationConfig: true,
    configValid: false,
    configError,
    enabledStages: Object.freeze(enabledStages),
    disabledStages: Object.freeze(disabledStages),
    conwipEnabled:
      typeof workAdmission?.enabled === "boolean" && workAdmission.enabled,
    conwipLowWater:
      typeof workAdmission?.lowWater === "number" &&
      Number.isFinite(workAdmission.lowWater)
        ? workAdmission.lowWater
        : null,
    conwipHighWater:
      typeof workAdmission?.highWater === "number" &&
      Number.isFinite(workAdmission.highWater)
        ? workAdmission.highWater
        : null,
    defaultAdapter,
    configuredReviewers: Object.freeze([...reviewers]),
    executionMode:
      typeof pipeline?.executionMode === "string"
        ? pipeline.executionMode
        : "unknown",
    runnerDefault:
      typeof compute?.agentRunner === "string"
        ? compute.agentRunner
        : "unknown",
  });
}

/**
 * Pure parser converting raw `automation.json` text (or `null` when absent) into a `RepoConfigResult`.
 */
export function summarizeAutomationConfig(
  repository: string,
  rawText: string | null,
  configPath: string = DEFAULT_CONFIG_PATH,
): RepoConfigResult {
  if (rawText === null) {
    return Object.freeze({
      summary: Object.freeze({
        repository,
        hasAutomationConfig: false,
        configValid: false,
        configError: null,
        enabledStages: Object.freeze([]),
        disabledStages: Object.freeze([]),
        conwipEnabled: false,
        conwipLowWater: null,
        conwipHighWater: null,
        defaultAdapter: "none",
        configuredReviewers: Object.freeze([]),
        executionMode: "none",
        runnerDefault: "none",
      }),
      rawConfig: null,
      resolvedConfig: null,
    });
  }

  let parsedRaw: Record<string, unknown> | null = null;
  try {
    parsedRaw = asRecord(JSON.parse(rawText) as unknown);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      summary: extractLenientSummary(
        repository,
        null,
        `Invalid JSON: ${message}`,
      ),
      rawConfig: null,
      resolvedConfig: null,
    });
  }

  try {
    const resolved = loadConfig({
      jsonText: rawText,
      sourcePath: configPath,
      strict: true,
    });
    const enabledStages = Object.entries(resolved.stages)
      .filter(([, cfg]) => cfg.enabled)
      .map(([name]) => name);
    const disabledStages = Object.entries(resolved.stages)
      .filter(([, cfg]) => !cfg.enabled)
      .map(([name]) => name);

    return Object.freeze({
      summary: Object.freeze({
        repository,
        hasAutomationConfig: true,
        configValid: true,
        configError: null,
        enabledStages: Object.freeze(enabledStages),
        disabledStages: Object.freeze(disabledStages),
        conwipEnabled: resolved.workAdmission.enabled,
        conwipLowWater: resolved.workAdmission.lowWater,
        conwipHighWater: resolved.workAdmission.highWater,
        defaultAdapter: resolved.execution.defaultHarness,
        configuredReviewers: deriveReviewersFromResolved(resolved, parsedRaw),
        executionMode: resolved.pipeline.executionMode,
        runnerDefault: resolved.compute.agentRunner,
      }),
      rawConfig: parsedRaw,
      resolvedConfig: resolved,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      summary: extractLenientSummary(repository, parsedRaw, message),
      rawConfig: parsedRaw,
      resolvedConfig: null,
    });
  }
}

function decodeContentsPayload(data: unknown): string | null {
  const rec = asRecord(data);
  if (!rec || typeof rec.content !== "string") return null;
  const encoding =
    typeof rec.encoding === "string" ? rec.encoding.toLowerCase() : "base64";
  if (encoding === "base64") {
    return Buffer.from(rec.content.replace(/\s+/gu, ""), "base64").toString(
      "utf8",
    );
  }
  return rec.content;
}

/**
 * Create a GitHub Contents API `RepoConfigProvider` backed by the conditional ETag client.
 */
export function createGitHubRepoConfigProvider(
  client: GitHubEtagClient,
): RepoConfigProvider {
  return Object.freeze({
    async loadRepoConfig(
      target: MonitoredRepoConfig,
    ): Promise<RepoConfigResult> {
      const configPath = target.configPath ?? DEFAULT_CONFIG_PATH;
      const repository = `${target.owner}/${target.repo}`;
      const encodedPath = configPath
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const route = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/contents/${encodedPath}`;
      try {
        const res = await client.getJson<Record<string, unknown>>(route, {
          project: slimRepoContents,
        });
        const decoded = decodeContentsPayload(res.data);
        return summarizeAutomationConfig(repository, decoded, configPath);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/\bHTTP 404\b/u.test(msg)) {
          return summarizeAutomationConfig(repository, null, configPath);
        }
        throw error;
      }
    },
  });
}
