/**
 * Bounded-concurrency multi-repo snapshot batch collector for `slices/daemon`.
 */

import type {
  CollectorErrorEntry,
  MonitoredRepoConfig,
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import { runWithConcurrency } from "./concurrency.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import { fetchRepoSnapshot } from "./repo-snapshot-fetcher.ts";
import { scrubToken } from "./token-provider.ts";

export interface CollectRepoSnapshotsBatchInput {
  readonly targets: readonly MonitoredRepoConfig[];
  readonly client: GitHubEtagClient;
  readonly observedAt: string;
  readonly concurrency: number;
  readonly conventionByRepo: ReadonlyMap<string, RepoConventionSummary>;
  readonly snapshotByRepo: Map<string, RepoSnapshotInput>;
  readonly token: string | null;
  readonly fetchRepo?: (
    target: MonitoredRepoConfig,
    observedAt: string,
  ) => Promise<RepoSnapshotInput>;
  readonly cycleErrors: CollectorErrorEntry[];
}

/**
 * Fetch open PR/issue snapshots for `targets` with bounded concurrency,
 * preserving target order, recording scrubbed warnings/errors, and falling back
 * to the last known snapshot per repository on transient failure.
 */
export async function collectRepoSnapshotsBatch(
  input: CollectRepoSnapshotsBatchInput,
): Promise<RepoSnapshotInput[]> {
  const targetKeys = new Set(input.targets.map((t) => `${t.owner}/${t.repo}`));
  if (targetKeys.size > 0) {
    for (const key of input.snapshotByRepo.keys()) {
      if (!targetKeys.has(key)) input.snapshotByRepo.delete(key);
    }
  }
  const outcomes = await runWithConcurrency(
    input.targets,
    input.concurrency,
    async (target) => {
      const repoKey = `${target.owner}/${target.repo}`;
      const convention = input.conventionByRepo.get(repoKey);
      const warnings: CollectorErrorEntry[] = [];
      try {
        const snap = input.fetchRepo
          ? await input.fetchRepo(target, input.observedAt)
          : await fetchRepoSnapshot(
              input.client,
              target,
              input.observedAt,
              convention,
              (warning) =>
                warnings.push(
                  Object.freeze({
                    repository: repoKey,
                    message: scrubToken(warning, input.token),
                  }),
                ),
            );
        return { repoKey, snap, warnings, error: null as string | null };
      } catch (error) {
        return {
          repoKey,
          snap: null,
          warnings,
          error: scrubToken(
            error instanceof Error ? error.message : String(error),
            input.token,
          ),
        };
      }
    },
  );

  const snapshots: RepoSnapshotInput[] = [];
  for (const outcome of outcomes) {
    input.cycleErrors.push(...outcome.warnings);
    if (outcome.snap !== null) {
      const lastSuccessAt =
        outcome.snap.gaps?.length || outcome.warnings.length
          ? input.snapshotByRepo.get(outcome.repoKey)?.lastSuccessAt
          : outcome.snap.observedAt;
      const snapshot = Object.freeze({
        ...outcome.snap,
        ...(lastSuccessAt ? { lastSuccessAt } : {}),
      });
      input.snapshotByRepo.set(outcome.repoKey, snapshot);
      snapshots.push(snapshot);
    } else if (outcome.error !== null) {
      input.cycleErrors.push(
        Object.freeze({
          repository: outcome.repoKey,
          message: outcome.error,
        }),
      );
      const previous = input.snapshotByRepo.get(outcome.repoKey);
      if (previous) snapshots.push(Object.freeze({ ...previous, stale: true }));
    }
  }
  return snapshots;
}
