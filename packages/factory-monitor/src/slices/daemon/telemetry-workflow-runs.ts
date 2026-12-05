/**
 * Live GitHub Actions workflow run fetcher for `slices/daemon`, including dedicated
 * conditional-ETag requests for `factory-intake.yml` and `factory-dossier.yml`
 * so high-volume PR pipelines never crowd out Intake/Dossier stage telemetry.
 */

import type {
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import {
  extractWorkflowStem,
  mapWorkflowRunsToEvents,
} from "./telemetry-mappers.ts";

const GENERAL_RUNS_PER_PAGE = 50;
const STAGE_RUNS_PER_PAGE = 10;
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
  readonly snapshot?: RepoSnapshotInput;
  readonly convention?: RepoConventionSummary;
  readonly artifactSpanRunIds: ReadonlySet<string>;
  readonly artifactLaneOutcomeRunIds: ReadonlySet<string>;
  readonly observedAt: string;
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

async function fetchWorkflowFileRuns(
  client: GitHubEtagClient,
  owner: string,
  repo: string,
  workflowFile: string,
  onWarning: ((message: string) => void) | undefined,
): Promise<Record<string, unknown>[]> {
  try {
    const res = await client.getJson<{
      workflow_runs?: Record<string, unknown>[];
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=${STAGE_RUNS_PER_PAGE}`,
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

/**
 * Fetch recent general workflow runs plus dedicated `factory-intake.yml` /
 * `factory-dossier.yml` runs (when enabled or missing from top-50), dedupe by `run.id`,
 * and map into canonical telemetry events and synthetic OTLP spans.
 */
export async function collectRepoWorkflowRuns(
  params: CollectRepoWorkflowRunsParams,
): Promise<Record<string, unknown>[]> {
  const {
    client,
    owner,
    repo,
    repoKey,
    snapshot,
    artifactSpanRunIds,
    artifactLaneOutcomeRunIds,
    observedAt,
    onWarning,
  } = params;
  const convention = params.convention ?? snapshot?.convention;

  let generalRuns: Record<string, unknown>[] = [];
  try {
    const res = await client.getJson<{
      workflow_runs?: Record<string, unknown>[];
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?per_page=${GENERAL_RUNS_PER_PAGE}`,
    );
    generalRuns = Array.isArray(res.data?.workflow_runs)
      ? res.data.workflow_runs
      : [];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes("HTTP 404")) {
      onWarning?.(repoKey, `workflow runs fetch failed: ${msg}`);
    }
    return [];
  }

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
            fetchWorkflowFileRuns(
              client,
              owner,
              repo,
              item.workflowFile,
              onWarning ? (msg) => onWarning(repoKey, msg) : undefined,
            ),
          ),
        )
      : [];

  const mergedRuns = mergeAndDedupeRuns([generalRuns, ...stageRunLists]);
  return mapWorkflowRunsToEvents(
    mergedRuns,
    repoKey,
    artifactSpanRunIds,
    artifactLaneOutcomeRunIds,
    observedAt,
  );
}
