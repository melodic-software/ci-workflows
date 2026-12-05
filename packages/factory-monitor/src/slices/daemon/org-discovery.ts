/**
 * Dynamic GitHub organization repository discovery with ETag caching,
 * bounded concurrency, and decoupled `.factory.json` convention inspection.
 */

import type {
  CollectorErrorEntry,
  MonitoredRepoConfig,
  RepoConventionSummary,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import type { RepoConfigProvider } from "./repo-config-provider.ts";
import { scrubToken } from "./token-provider.ts";

const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 16;
const DEFAULT_MAX_PAGES = 10;
const PER_PAGE = 100;

interface RawOrgRepo {
  readonly name?: unknown;
  readonly owner?: { readonly login?: unknown } | null;
  readonly archived?: unknown;
  readonly disabled?: unknown;
  readonly default_branch?: unknown;
}

export interface DiscoverOrgRepositoriesOptions {
  readonly client: GitHubEtagClient;
  readonly org: string;
  readonly configProvider: RepoConfigProvider;
  readonly concurrency?: number;
  readonly maxPages?: number;
  readonly includeWithoutConfig?: boolean;
}

export interface OrgDiscoveryResult {
  readonly org: string;
  readonly scannedRepoCount: number;
  readonly activeRepoCount: number;
  readonly repositories: readonly MonitoredRepoConfig[];
  readonly conventions: readonly RepoConventionSummary[];
  readonly skippedWithoutConfig: number;
  readonly errors: readonly CollectorErrorEntry[];
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item);
      }
    }
  }

  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Discover active, non-archived repositories in `org` that declare `.factory.json`.
 * Uses conditional ETag requests via `client` and bounded worker concurrency.
 */
export async function discoverOrgRepositories(
  options: DiscoverOrgRepositoriesOptions,
): Promise<OrgDiscoveryResult> {
  const org = options.org.trim();
  if (!org || /[\s/]/u.test(org)) {
    throw new RangeError(
      `--org must be a valid organization name (got "${options.org}")`,
    );
  }

  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENCY, options.concurrency ?? DEFAULT_CONCURRENCY),
  );
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
  const includeWithoutConfig = options.includeWithoutConfig === true;

  const rawRepos: RawOrgRepo[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await options.client.getJson<RawOrgRepo[]>(
      `/orgs/${encodeURIComponent(org)}/repos?type=all&sort=pushed&per_page=${PER_PAGE}&page=${page}`,
    );
    const pageItems = Array.isArray(res.data) ? res.data : [];
    rawRepos.push(...pageItems);
    if (pageItems.length < PER_PAGE) break;
  }

  const activeTargets: MonitoredRepoConfig[] = [];
  for (const item of rawRepos) {
    if (item?.archived === true || item?.disabled === true) continue;
    const repoName = typeof item?.name === "string" ? item.name.trim() : "";
    if (!repoName) continue;
    const ownerLogin =
      typeof item?.owner?.login === "string" && item.owner.login.trim() !== ""
        ? item.owner.login.trim()
        : org;
    const defaultBranch =
      typeof item?.default_branch === "string" &&
      item.default_branch.trim() !== ""
        ? item.default_branch.trim()
        : undefined;
    activeTargets.push(
      Object.freeze({
        owner: ownerLogin,
        repo: repoName,
        ...(defaultBranch ? { defaultBranch } : {}),
      }),
    );
  }

  const repositories: MonitoredRepoConfig[] = [];
  const conventions: RepoConventionSummary[] = [];
  const errors: CollectorErrorEntry[] = [];
  let skippedWithoutConfig = 0;

  const outcomes = await runWithConcurrency(
    activeTargets,
    concurrency,
    async (target) => {
      try {
        const result = await options.configProvider.loadRepoConfig(target);
        return { target, result, error: null as string | null };
      } catch (error) {
        return {
          target,
          result: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  for (const outcome of outcomes) {
    const repoKey = `${outcome.target.owner}/${outcome.target.repo}`;
    if (outcome.error !== null) {
      errors.push(
        Object.freeze({ repository: repoKey, message: outcome.error }),
      );
      continue;
    }
    const summary = outcome.result?.summary;
    if (!summary) continue;

    if (!summary.hasFactoryConfig) {
      skippedWithoutConfig += 1;
      if (!includeWithoutConfig) continue;
    }

    repositories.push(Object.freeze({ ...outcome.target }));
    conventions.push(summary);
  }

  repositories.sort((a, b) =>
    `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
  );
  conventions.sort((a, b) => a.repository.localeCompare(b.repository));

  return Object.freeze({
    org,
    scannedRepoCount: rawRepos.length,
    activeRepoCount: activeTargets.length,
    repositories: Object.freeze(repositories),
    conventions: Object.freeze(conventions),
    skippedWithoutConfig,
    errors: Object.freeze(errors),
  });
}

/**
 * Merge discovered and explicitly configured repositories, deduplicating by `owner/repo`.
 */
export function mergeRepoTargets(
  discovered: readonly MonitoredRepoConfig[],
  explicit: readonly MonitoredRepoConfig[],
): readonly MonitoredRepoConfig[] {
  const byKey = new Map<string, MonitoredRepoConfig>();
  for (const repo of discovered) {
    byKey.set(`${repo.owner}/${repo.repo}`, repo);
  }
  for (const repo of explicit) {
    const key = `${repo.owner}/${repo.repo}`;
    const existing = byKey.get(key);
    byKey.set(key, existing ? Object.freeze({ ...existing, ...repo }) : repo);
  }
  return Object.freeze(
    [...byKey.values()].sort((a, b) =>
      `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
    ),
  );
}

/**
 * Retain previously discovered repositories whose config lookup transiently errored during rediscovery,
 * while pruning repositories confirmed absent, archived, or ineligible.
 */
export function mergeRediscoveredRepos(
  previous: readonly MonitoredRepoConfig[],
  discovered: readonly MonitoredRepoConfig[],
  errors: readonly CollectorErrorEntry[],
): readonly MonitoredRepoConfig[] {
  if (previous.length === 0 || errors.length === 0) return discovered;
  const erroredKeys = new Set(errors.map((e) => e.repository));
  const preserved = previous.filter((repo) =>
    erroredKeys.has(`${repo.owner}/${repo.repo}`),
  );
  if (preserved.length === 0) return discovered;
  return mergeRepoTargets(preserved, discovered);
}

export interface RefreshTargetsState {
  discoveredRepos: readonly MonitoredRepoConfig[];
  lastDiscoverySucceeded: boolean;
}

export interface RefreshTargetsInput {
  readonly client: GitHubEtagClient;
  readonly configProvider: RepoConfigProvider;
  readonly org?: string;
  readonly explicitRepos: readonly MonitoredRepoConfig[];
  readonly conventionByRepo: Map<string, RepoConventionSummary>;
  readonly state: RefreshTargetsState;
  readonly cycleCount: number;
  readonly discoveryIntervalCycles: number;
  readonly discoveryConcurrency?: number;
  readonly shouldLoadExplicitConfig: boolean;
  readonly token: string | null;
  readonly cycleErrors: CollectorErrorEntry[];
}

/**
 * Refresh org-discovered and explicitly configured targets and their `.factory.json` conventions.
 */
export async function refreshMonitoredTargets(
  input: RefreshTargetsInput,
): Promise<readonly MonitoredRepoConfig[]> {
  const isPeriodicCadence =
    input.cycleCount === 1 ||
    (input.cycleCount - 1) % input.discoveryIntervalCycles === 0;
  const shouldDiscover =
    Boolean(input.org) &&
    (isPeriodicCadence ||
      !input.state.lastDiscoverySucceeded ||
      input.state.discoveredRepos.length === 0);

  if (input.org && shouldDiscover) {
    try {
      const discovered = await discoverOrgRepositories({
        client: input.client,
        org: input.org,
        configProvider: input.configProvider,
        ...(input.discoveryConcurrency !== undefined
          ? { concurrency: input.discoveryConcurrency }
          : {}),
      });
      input.state.lastDiscoverySucceeded = true;
      input.state.discoveredRepos = mergeRediscoveredRepos(
        input.state.discoveredRepos,
        discovered.repositories,
        discovered.errors,
      );
      for (const summary of discovered.conventions) {
        input.conventionByRepo.set(summary.repository, summary);
      }
      for (const err of discovered.errors) {
        input.cycleErrors.push(
          Object.freeze({
            repository: err.repository,
            message: scrubToken(err.message, input.token),
          }),
        );
      }
    } catch (error) {
      input.state.lastDiscoverySucceeded = false;
      const msg = error instanceof Error ? error.message : String(error);
      input.cycleErrors.push(
        Object.freeze({
          repository: `org:${input.org}`,
          message: scrubToken(msg, input.token),
        }),
      );
    }
  }

  const targets = mergeRepoTargets(
    input.state.discoveredRepos,
    input.explicitRepos,
  );
  if (input.shouldLoadExplicitConfig) {
    for (const target of input.explicitRepos) {
      const key = `${target.owner}/${target.repo}`;
      if (!isPeriodicCadence && input.conventionByRepo.has(key)) continue;
      try {
        const cfg = await input.configProvider.loadRepoConfig(target);
        input.conventionByRepo.set(key, cfg.summary);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        input.cycleErrors.push(
          Object.freeze({
            repository: key,
            message: `.factory.json convention load failed: ${scrubToken(msg, input.token)}`,
          }),
        );
      }
    }
  }
  return targets;
}
