/**
 * Decoupled per-repository `.factory.json` convention adapter for `slices/daemon`.
 * Reads each repository's `.factory.json` via ETag-cached GitHub API calls and
 * summarizes enabled stages, CONWIP caps, default adapter, and configured reviewers.
 */

import {
  DEFAULT_CONFIG_PATH,
  loadConfig,
  type ResolvedFactoryConfig,
} from "@melodic-software/factory-core";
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
  readonly resolvedConfig: ResolvedFactoryConfig | null;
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
  const rawReviewers = raw.reviewers;
  if (!Array.isArray(rawReviewers)) return [];
  return rawReviewers
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function deriveReviewersFromResolved(
  resolved: ResolvedFactoryConfig,
  raw: Record<string, unknown> | null,
): readonly string[] {
  const reviewers = new Set<string>(extractExplicitReviewers(raw));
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
    const route = resolved.routing.stages[stage];
    if (route && route.enabled === false) continue;
    const provider =
      route?.mode === "deterministic"
        ? "deterministic"
        : (route?.adapter ?? resolved.routing.defaultAdapter);
    const suffix = route?.model ? `${provider}/${route.model}` : provider;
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
    if (rec?.enabled === true) enabledStages.push(stage);
    else if (rec?.enabled === false) disabledStages.push(stage);
  }
  const conveyor = asRecord(raw?.conveyor);
  const conwip = asRecord(conveyor?.conwip);
  const routing = asRecord(raw?.routing);
  const pipeline = asRecord(raw?.pipeline);
  const runner = asRecord(raw?.runner);
  const defaultAdapter =
    typeof routing?.defaultAdapter === "string"
      ? routing.defaultAdapter
      : "unknown";
  const reviewers = new Set<string>(extractExplicitReviewers(raw));
  const routingStages = asRecord(routing?.stages) ?? {};
  for (const stage of enabledStages) {
    if (!REVIEW_STAGE_NAMES.has(stage)) continue;
    const route = asRecord(routingStages[stage]);
    const adapter =
      typeof route?.adapter === "string" ? route.adapter : defaultAdapter;
    reviewers.add(`${stage}:${adapter}`);
  }

  return Object.freeze({
    repository,
    hasFactoryConfig: true,
    configValid: false,
    configError,
    enabledStages: Object.freeze(enabledStages),
    disabledStages: Object.freeze(disabledStages),
    conwipEnabled: conwip?.enabled === true,
    conwipLowWater:
      typeof conwip?.lowWater === "number" && Number.isFinite(conwip.lowWater)
        ? conwip.lowWater
        : null,
    conwipHighWater:
      typeof conwip?.highWater === "number" && Number.isFinite(conwip.highWater)
        ? conwip.highWater
        : null,
    defaultAdapter,
    configuredReviewers: Object.freeze([...reviewers]),
    executionMode:
      typeof pipeline?.executionMode === "string"
        ? pipeline.executionMode
        : "unknown",
    runnerDefault:
      typeof runner?.default === "string" ? runner.default : "unknown",
  });
}

/**
 * Pure parser converting raw `.factory.json` text (or `null` when absent) into a `RepoConfigResult`.
 */
export function summarizeFactoryConfig(
  repository: string,
  rawText: string | null,
  configPath: string = DEFAULT_CONFIG_PATH,
): RepoConfigResult {
  if (rawText === null) {
    return Object.freeze({
      summary: Object.freeze({
        repository,
        hasFactoryConfig: false,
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
    const resolved = loadConfig({ [configPath]: rawText }, { configPath });
    const enabledStages = Object.entries(resolved.stages)
      .filter(([, cfg]) => cfg.enabled)
      .map(([name]) => name);
    const disabledStages = Object.entries(resolved.stages)
      .filter(([, cfg]) => !cfg.enabled)
      .map(([name]) => name);

    return Object.freeze({
      summary: Object.freeze({
        repository,
        hasFactoryConfig: true,
        configValid: true,
        configError: null,
        enabledStages: Object.freeze(enabledStages),
        disabledStages: Object.freeze(disabledStages),
        conwipEnabled: resolved.conveyor.conwip.enabled,
        conwipLowWater: resolved.conveyor.conwip.lowWater,
        conwipHighWater: resolved.conveyor.conwip.highWater,
        defaultAdapter: resolved.routing.defaultAdapter,
        configuredReviewers: deriveReviewersFromResolved(resolved, parsedRaw),
        executionMode: resolved.pipeline.executionMode,
        runnerDefault: resolved.runner.default,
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
        return summarizeFactoryConfig(repository, decoded, configPath);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/\bHTTP 404\b/u.test(msg)) {
          return summarizeFactoryConfig(repository, null, configPath);
        }
        throw error;
      }
    },
  });
}
