/**
 * Live GitHub Actions workflow run fetcher for `slices/daemon`, including dedicated
 * conditional-ETag requests for `factory-intake.yml` and `factory-dossier.yml`
 * so high-volume PR pipelines never crowd out Intake/Dossier stage telemetry.
 */

import type {
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import {
  collectPositiveRunTimings,
  type WorkflowRunTiming,
} from "./artifact-timing.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import { slimWorkflowRunsResponse } from "./github-payload-slim.ts";
import {
  buildMainBranchCoverageEvent,
  extractMainBranchCiEvents,
  hasCompleteMainWindowCoverage,
  MAIN_BRANCH_RUNS_PER_PAGE,
} from "./main-branch-red.ts";
import {
  extractWorkflowStem,
  mapWorkflowRunsToEvents,
} from "./telemetry-mappers.ts";
import {
  isIsoAtOrAfterCutoff,
  parseSinceCutoff,
  type SinceCutoff,
} from "./telemetry-since.ts";

export { parseSinceCutoff, type SinceCutoff };

const GENERAL_RUNS_PER_PAGE = 50;
const STAGE_RUNS_PER_PAGE = 10;
const MAIN_BRANCH_RUNS_MAX_PAGES = 5;
const PRIMARY_MAIN_CI_WORKFLOW_FILE = "pr-require-checks.yml";
const DEDICATED_STAGE_WORKFLOWS = Object.freeze([
  Object.freeze({
    stage: "intake" as const,
    stem: "factory-intake",
    workflowFile: "factory-intake.yml",
  }),
  Object.freeze({
    stage: "dossier" as const,
    stem: "factory-dossier",
    workflowFile: "factory-dossier.yml",
  }),
]);

export interface CollectRepoWorkflowRunsParams {
  readonly client: GitHubEtagClient;
  readonly owner: string;
  readonly repo: string;
  readonly repoKey: string;
  readonly defaultBranch?: string;
  readonly snapshot?: RepoSnapshotInput;
  readonly convention?: RepoConventionSummary;
  readonly artifactSpanRunIds: ReadonlySet<string>;
  readonly artifactLaneOutcomeRunIds: ReadonlySet<string>;
  readonly observedAt: string;
  readonly since?: string;
  readonly onWarning?: (repository: string, message: string) => void;
}

function hasCompletedStageRun(
  runs: readonly Record<string, unknown>[],
  stem: string,
): boolean {
  return runs.some(
    (run) =>
      typeof run?.status === "string" &&
      run.status.toLowerCase() === "completed" &&
      extractWorkflowStem(run) === stem,
  );
}

function shouldFetchStageWorkflow(
  stage: "intake" | "dossier",
  stem: string,
  generalRuns: readonly Record<string, unknown>[],
  snapshot: RepoSnapshotInput | undefined,
  convention: RepoConventionSummary | undefined,
): boolean {
  if (convention?.enabledStages.includes(stage) === true) return true;
  if (hasCompletedStageRun(generalRuns, stem)) return false;
  if (convention?.disabledStages.includes(stage) === true) return false;
  return (
    (snapshot?.prs.length ?? 0) > 0 || convention?.hasFactoryConfig === true
  );
}

/**
 * Merge multiple GitHub workflow run arrays and deduplicate by numeric `run.id`,
 * preserving first-seen order.
 */
export function mergeAndDedupeRuns(
  runLists: readonly (readonly Record<string, unknown>[])[],
): Record<string, unknown>[] {
  const seenIds = new Set<number>();
  const merged: Record<string, unknown>[] = [];
  for (const list of runLists) {
    for (const run of list) {
      if (!run || typeof run !== "object") continue;
      const id = typeof run.id === "number" ? run.id : null;
      if (id !== null) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      merged.push(run);
    }
  }
  return merged;
}

function isRunAtOrAfterCutoff(
  run: Record<string, unknown>,
  cutoffMs: number,
): boolean {
  const raw = run.updated_at || run.run_started_at || run.created_at || "";
  return isIsoAtOrAfterCutoff(raw, cutoffMs);
}

async function fetchWorkflowFileRuns(params: {
  readonly client: GitHubEtagClient;
  readonly owner: string;
  readonly repo: string;
  readonly workflowFile: string;
  readonly sinceIso?: string;
  readonly onWarning?: (message: string) => void;
}): Promise<Record<string, unknown>[]> {
  const { client, owner, repo, workflowFile, sinceIso, onWarning } = params;
  const createdQuery = sinceIso
    ? `&created=${encodeURIComponent(`>=${sinceIso}`)}`
    : "";
  try {
    const res = await client.getJson<{
      workflow_runs?: Record<string, unknown>[];
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=${STAGE_RUNS_PER_PAGE}${createdQuery}`,
      { project: slimWorkflowRunsResponse },
    );
    return Array.isArray(res.data?.workflow_runs) ? res.data.workflow_runs : [];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes("HTTP 404")) {
      onWarning?.(`workflow ${workflowFile} runs fetch failed: ${msg}`);
    }
    return [];
  }
}

interface FetchMainBranchRunsResult {
  readonly runs: Record<string, unknown>[];
  readonly incompleteCoverage: boolean;
}

async function paginateMainBranchRuns(
  client: GitHubEtagClient,
  basePath: string,
  observedAt: string,
  signalMissingOnFirstPage: boolean,
  onWarning?: (message: string) => void,
): Promise<FetchMainBranchRunsResult & { readonly missingWorkflow?: boolean }> {
  const pageLists: Record<string, unknown>[][] = [];

  for (let page = 1; page <= MAIN_BRANCH_RUNS_MAX_PAGES; page += 1) {
    let pageRuns: Record<string, unknown>[];
    try {
      const res = await client.getJson<{
        workflow_runs?: Record<string, unknown>[];
      }>(`${basePath}&page=${page}`, { project: slimWorkflowRunsResponse });
      pageRuns = Array.isArray(res.data?.workflow_runs)
        ? res.data.workflow_runs
        : [];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("HTTP 404")) {
        if (signalMissingOnFirstPage && page === 1) {
          return { runs: [], incompleteCoverage: false, missingWorkflow: true };
        }
        return {
          runs: mergeAndDedupeRuns(pageLists),
          incompleteCoverage: false,
        };
      }
      onWarning?.(
        `main-branch workflow runs fetch failed (page ${page}): ${msg}`,
      );
      return { runs: [], incompleteCoverage: true };
    }

    pageLists.push(pageRuns);
    if (
      hasCompleteMainWindowCoverage(
        pageRuns,
        observedAt,
        MAIN_BRANCH_RUNS_PER_PAGE,
      )
    ) {
      return {
        runs: mergeAndDedupeRuns(pageLists),
        incompleteCoverage: false,
      };
    }
  }

  return {
    runs: mergeAndDedupeRuns(pageLists),
    incompleteCoverage: true,
  };
}

async function fetchMainBranchRuns(params: {
  readonly client: GitHubEtagClient;
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch: string;
  readonly observedAt: string;
  readonly onWarning?: (message: string) => void;
}): Promise<FetchMainBranchRunsResult> {
  const { client, owner, repo, defaultBranch, observedAt, onWarning } = params;
  const repoPrefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const branchParam = encodeURIComponent(defaultBranch);
  const primaryPath = `${repoPrefix}/actions/workflows/${encodeURIComponent(PRIMARY_MAIN_CI_WORKFLOW_FILE)}/runs?branch=${branchParam}&status=completed&per_page=${MAIN_BRANCH_RUNS_PER_PAGE}`;

  const primary = await paginateMainBranchRuns(
    client,
    primaryPath,
    observedAt,
    true,
    onWarning,
  );
  if (!primary.missingWorkflow) {
    return {
      runs: primary.runs,
      incompleteCoverage: primary.incompleteCoverage,
    };
  }

  const fallbackPath = `${repoPrefix}/actions/runs?branch=${branchParam}&event=push&status=completed&per_page=${MAIN_BRANCH_RUNS_PER_PAGE}`;
  return paginateMainBranchRuns(
    client,
    fallbackPath,
    observedAt,
    false,
    onWarning,
  );
}

export interface CollectedWorkflowRunsResult {
  readonly events: Record<string, unknown>[];
  readonly runTimingById: ReadonlyMap<string, WorkflowRunTiming>;
}

/**
 * Fetch recent general workflow runs plus dedicated `factory-intake.yml` /
 * `factory-dossier.yml` runs (when enabled or missing from top-50), dedupe by `run.id`,
 * apply optional `since` cutover filtering, and return canonical telemetry events,
 * default-branch `main-branch-ci` events, and positive run timings by `runId`.
 */
export async function collectRepoWorkflowRunsWithTiming(
  params: CollectRepoWorkflowRunsParams,
): Promise<CollectedWorkflowRunsResult> {
  const {
    client,
    owner,
    repo,
    repoKey,
    defaultBranch,
    snapshot,
    artifactSpanRunIds,
    artifactLaneOutcomeRunIds,
    observedAt,
    since,
    onWarning,
  } = params;
  const convention = params.convention ?? snapshot?.convention;
  const cutoff = parseSinceCutoff(since);
  const createdQuery = cutoff
    ? `&created=${encodeURIComponent(`>=${cutoff.iso}`)}`
    : "";

  const resolvedBranch = defaultBranch?.trim() || "main";
  const [generalResult, mainBranchResult] = await Promise.all([
    client
      .getJson<{ workflow_runs?: Record<string, unknown>[] }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?per_page=${GENERAL_RUNS_PER_PAGE}${createdQuery}`,
        { project: slimWorkflowRunsResponse },
      )
      .then((res) => ({
        ok: true as const,
        runs: Array.isArray(res.data?.workflow_runs)
          ? res.data.workflow_runs
          : [],
      }))
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("HTTP 404")) {
          onWarning?.(repoKey, `workflow runs fetch failed: ${msg}`);
        }
        return { ok: false as const, runs: [] as Record<string, unknown>[] };
      }),
    fetchMainBranchRuns({
      client,
      owner,
      repo,
      defaultBranch: resolvedBranch,
      observedAt,
      ...(onWarning ? { onWarning: (msg) => onWarning(repoKey, msg) } : {}),
    }),
  ]);

  if (!generalResult.ok) {
    return { events: [], runTimingById: new Map() };
  }
  const generalRuns = generalResult.runs;

  const neededStages = DEDICATED_STAGE_WORKFLOWS.filter((item) =>
    shouldFetchStageWorkflow(
      item.stage,
      item.stem,
      generalRuns,
      snapshot,
      convention,
    ),
  );

  const stageRunLists =
    neededStages.length > 0
      ? await Promise.all(
          neededStages.map((item) =>
            fetchWorkflowFileRuns({
              client,
              owner,
              repo,
              workflowFile: item.workflowFile,
              ...(cutoff ? { sinceIso: cutoff.iso } : {}),
              ...(onWarning
                ? { onWarning: (msg) => onWarning(repoKey, msg) }
                : {}),
            }),
          ),
        )
      : [];

  const dedupedRuns = mergeAndDedupeRuns([generalRuns, ...stageRunLists]);
  const mergedRuns = cutoff
    ? dedupedRuns.filter((run) => isRunAtOrAfterCutoff(run, cutoff.ms))
    : dedupedRuns;
  const runEvents = mapWorkflowRunsToEvents(
    mergedRuns,
    repoKey,
    artifactSpanRunIds,
    artifactLaneOutcomeRunIds,
    observedAt,
  );
  const mainCoverageComplete = !mainBranchResult.incompleteCoverage;
  const mainCiEvents = mainCoverageComplete
    ? extractMainBranchCiEvents(
        mainBranchResult.runs,
        repoKey,
        resolvedBranch,
        observedAt,
      )
    : [
        buildMainBranchCoverageEvent(
          repoKey,
          resolvedBranch,
          false,
          observedAt,
        ),
      ];
  return {
    events: [...runEvents, ...mainCiEvents],
    runTimingById: collectPositiveRunTimings(mergedRuns),
  };
}

/**
 * Fetch recent general and dedicated stage workflow runs and map into canonical telemetry events.
 */
export async function collectRepoWorkflowRuns(
  params: CollectRepoWorkflowRunsParams,
): Promise<Record<string, unknown>[]> {
  const result = await collectRepoWorkflowRunsWithTiming(params);
  return result.events;
}
