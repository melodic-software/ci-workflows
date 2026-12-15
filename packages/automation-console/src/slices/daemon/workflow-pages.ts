import type { GitHubEtagClient } from "./github-etag-client.ts";
import { slimWorkflowRunsResponse } from "./github-payload-slim.ts";

const STAGE_RUNS_PER_PAGE = 10;
/**
 * Merge multiple GitHub workflow run arrays and deduplicate by numeric `run.id`,
 * preserving first-seen order.
 */
export function mergeAndDedupeRuns(
  runLists: readonly (readonly Record<string, unknown>[])[],
): Record<string, unknown>[] {
  const seenIds = new Map<number, number>();
  const merged: Record<string, unknown>[] = [];
  for (const list of runLists) {
    for (const run of list) {
      if (!run || typeof run !== "object") continue;
      const id = typeof run.id === "number" ? run.id : null;
      if (id !== null) {
        const index = seenIds.get(id);
        if (index !== undefined) {
          if (
            Number(run.run_attempt ?? 1) >
            Number(merged[index]?.run_attempt ?? 1)
          )
            merged[index] = run;
          continue;
        }
        seenIds.set(id, merged.length);
      }
      merged.push(run);
    }
  }
  return merged;
}

export async function fetchWorkflowFileRuns(params: {
  readonly client: GitHubEtagClient;
  readonly owner: string;
  readonly repo: string;
  readonly workflowFile: string;
  readonly sinceIso?: string;
  readonly onLimit?: (message: string) => void;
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
    const runs = Array.isArray(res.data?.workflow_runs)
      ? res.data.workflow_runs
      : [];
    if (
      res.hasNextPage ||
      (res.hasNextPage === undefined && runs.length >= STAGE_RUNS_PER_PAGE)
    )
      params.onLimit?.(`${workflowFile} · ${runs.length} recent runs`);
    return runs;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes("HTTP 404")) {
      onWarning?.(`workflow ${workflowFile} runs fetch failed: ${msg}`);
    }
    return [];
  }
}
