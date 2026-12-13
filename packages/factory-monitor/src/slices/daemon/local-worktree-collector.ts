/**
 * Strictly read-only local worktree collector for `slices/daemon`.
 * Auto-discovers local clones under `reposRoot` (defaulting to `git config --path --get ghq.root`)
 * and audits worktrees using `git --no-optional-locks` without mutating git state or disk.
 */

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type {
  MonitoredRepoConfig,
  WorktreeAuditEntry,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { parseWorktreeListPorcelain } from "../worktree-audit/index.mjs";

const DEFAULT_STALE_DAYS = 7;
const DEFAULT_AUDIT_INTERVAL_CYCLES = 5;
const DEFAULT_MAX_STATUS_CHECKS_PER_REPO = 25;
const MS_PER_DAY = 86_400_000;
const GIT_TIMEOUT_MS = 5_000;

export interface LocalWorktreeCollectorOptions {
  readonly reposRoot?: string;
  readonly staleDays?: number;
  readonly auditIntervalCycles?: number;
  readonly maxStatusChecksPerRepo?: number;
  readonly nowMs?: () => number;
  readonly runGit?: (cwd: string, args: readonly string[]) => string;
  readonly resolveGhqRoot?: () => string | null;
  readonly getMtimeMs?: (targetPath: string) => number | null;
  readonly pathExists?: (targetPath: string) => boolean;
}

export interface LocalWorktreeAuditInput {
  readonly targets: readonly MonitoredRepoConfig[];
  readonly cycleCount: number;
  readonly observedAt: string;
}

export interface LocalWorktreeCollector {
  readonly auditIfDue: (
    input: LocalWorktreeAuditInput,
  ) => WorktreeAuditReport | null;
  readonly getLastReport: () => WorktreeAuditReport | null;
  readonly getResolvedReposRoot: () => string | null;
}

function defaultRunGit(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "core.preloadindex=false",
      "-c",
      "core.fsmonitor=false",
      "-C",
      cwd,
      ...args,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    },
  );
}

function defaultResolveGhqRoot(): string | null {
  try {
    const out = execFileSync(
      "git",
      ["--no-optional-locks", "config", "--path", "--get", "ghq.root"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
      },
    ).trim();
    return out !== "" ? out : null;
  } catch {
    return null;
  }
}

function defaultGetMtimeMs(targetPath: string): number | null {
  try {
    return existsSync(targetPath) ? statSync(targetPath).mtimeMs : null;
  } catch {
    return null;
  }
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.trim() !== "" &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("..") &&
    !segment.includes("\0")
  );
}

/**
 * Resolve the local clone directory for one monitored repository under `reposRoot`.
 */
export function resolveLocalRepoCloneDir(
  reposRoot: string,
  target: MonitoredRepoConfig,
  pathExists: (targetPath: string) => boolean = existsSync,
): string | null {
  if (!isSafePathSegment(target.owner) || !isSafePathSegment(target.repo)) {
    return null;
  }
  const candidates = [
    path.join(reposRoot, "github.com", target.owner, target.repo),
    path.join(reposRoot, target.owner, target.repo),
    path.join(reposRoot, target.repo),
  ];
  for (const candidate of candidates) {
    if (pathExists(path.join(candidate, ".git"))) {
      return candidate;
    }
  }
  return null;
}

function entryIssuePriority(
  entry: WorktreeAuditEntry,
  prunable: boolean,
): number {
  let score = 0;
  if (entry.dirty) score += 100;
  if (entry.locked) score += 50;
  if (prunable) score += 30;
  if (entry.stale) score += 20;
  if (entry.detached) score += 10;
  return score;
}

/**
 * Create a strictly read-only multi-repo local worktree auditor with bounded per-repo `git status`
 * checks and periodic cadence caching.
 */
export function createLocalWorktreeCollector(
  options: LocalWorktreeCollectorOptions = {},
): LocalWorktreeCollector {
  const staleDays = Math.max(1, options.staleDays ?? DEFAULT_STALE_DAYS);
  const auditIntervalCycles = Math.max(
    1,
    options.auditIntervalCycles ?? DEFAULT_AUDIT_INTERVAL_CYCLES,
  );
  const maxStatusChecksPerRepo = Math.max(
    1,
    options.maxStatusChecksPerRepo ?? DEFAULT_MAX_STATUS_CHECKS_PER_REPO,
  );
  const nowMs = options.nowMs ?? Date.now;
  const runGit = options.runGit ?? defaultRunGit;
  const resolveGhqRoot = options.resolveGhqRoot ?? defaultResolveGhqRoot;
  const getMtimeMs = options.getMtimeMs ?? defaultGetMtimeMs;
  const pathExists = options.pathExists ?? existsSync;

  let reposRootResolved = false;
  let cachedReposRoot: string | null = null;
  let lastReport: WorktreeAuditReport | null = null;

  function getReposRoot(): string | null {
    if (reposRootResolved) return cachedReposRoot;
    reposRootResolved = true;
    if (options.reposRoot && options.reposRoot.trim() !== "") {
      cachedReposRoot = path.resolve(options.reposRoot.trim());
    } else {
      const ghqRoot = resolveGhqRoot();
      cachedReposRoot = ghqRoot ? path.resolve(ghqRoot) : null;
    }
    return cachedReposRoot;
  }

  function auditSingleRepo(
    repoDir: string,
    currentNowMs: number,
    repository: string,
  ): {
    readonly items: {
      readonly entry: WorktreeAuditEntry;
      readonly prunable: boolean;
    }[];
    readonly dirtyCount: number;
    readonly staleCount: number;
    readonly lockedCount: number;
  } {
    const rawPorcelain = runGit(repoDir, ["worktree", "list", "--porcelain"]);
    const parsed = parseWorktreeListPorcelain(rawPorcelain);

    const inspected = parsed.map((item) => {
      const mtimeMs = getMtimeMs(item.path);
      const exists = pathExists(item.path) || mtimeMs !== null;
      const missingOrPrunable = item.prunable || !exists;
      return { item, mtimeMs, exists, missingOrPrunable };
    });

    const statusEligibleIndices = inspected
      .map((row, idx) => ({ idx, row }))
      .filter(({ row }) => !row.missingOrPrunable)
      .sort(
        (a, b) =>
          (b.row.mtimeMs ?? -1) - (a.row.mtimeMs ?? -1) ||
          a.row.item.path.localeCompare(b.row.item.path),
      )
      .slice(0, maxStatusChecksPerRepo);
    const statusCheckIndexSet = new Set(
      statusEligibleIndices.map(({ idx }) => idx),
    );

    const items: {
      readonly entry: WorktreeAuditEntry;
      readonly prunable: boolean;
    }[] = [];
    let dirtyCount = 0;
    let staleCount = 0;
    let lockedCount = 0;

    for (let idx = 0; idx < inspected.length; idx += 1) {
      const row = inspected[idx];
      if (!row) continue;
      const { item, mtimeMs, missingOrPrunable } = row;
      const reasons: string[] = [];
      let dirty = false;
      let statusChecked = false;

      if (missingOrPrunable) {
        reasons.push("missing or prunable worktree directory");
      } else if (statusCheckIndexSet.has(idx)) {
        try {
          const statusOut = runGit(item.path, [
            "status",
            "--porcelain",
            "--ignore-submodules=dirty",
          ]);
          statusChecked = true;
          dirty = statusOut.trim() !== "";
          if (dirty) reasons.push("uncommitted changes");
        } catch {
          reasons.push("git status unreadable");
        }
      }

      const ageDays =
        mtimeMs !== null
          ? Math.floor((currentNowMs - mtimeMs) / MS_PER_DAY)
          : 0;
      const stale = missingOrPrunable || ageDays >= staleDays;
      if (stale) reasons.push(`stale (>=${staleDays}d or missing)`);
      if (item.detached) reasons.push("detached HEAD");
      if (item.locked) reasons.push("locked");

      if (dirty) dirtyCount += 1;
      if (stale) staleCount += 1;
      if (item.locked) lockedCount += 1;

      items.push({
        prunable: missingOrPrunable,
        entry: Object.freeze({
          path: item.path,
          repository,
          statusChecked,
          branch: item.branch || "(detached)",
          headSha: item.headSha,
          dirty,
          detached: item.detached,
          locked: item.locked,
          stale,
          reasons: Object.freeze(reasons),
        }),
      });
    }

    return { items, dirtyCount, staleCount, lockedCount };
  }

  function auditIfDue(
    input: LocalWorktreeAuditInput,
  ): WorktreeAuditReport | null {
    const isDue =
      input.cycleCount === 1 ||
      (input.cycleCount - 1) % auditIntervalCycles === 0;
    if (!isDue) return lastReport;

    const reposRoot = getReposRoot();
    if (!reposRoot) {
      lastReport = null;
      return null;
    }

    const currentNowMs = nowMs();
    const seenRepoDirs = new Set<string>();
    const allItems: {
      readonly entry: WorktreeAuditEntry;
      readonly prunable: boolean;
    }[] = [];
    let dirtyCount = 0;
    let staleCount = 0;
    let lockedCount = 0;
    let auditedRepoCount = 0;

    for (const target of input.targets) {
      const repoDir = resolveLocalRepoCloneDir(reposRoot, target, pathExists);
      if (!repoDir || seenRepoDirs.has(repoDir)) continue;
      seenRepoDirs.add(repoDir);
      try {
        const result = auditSingleRepo(
          repoDir,
          currentNowMs,
          `${target.owner}/${target.repo}`,
        );
        auditedRepoCount += 1;
        dirtyCount += result.dirtyCount;
        staleCount += result.staleCount;
        lockedCount += result.lockedCount;
        allItems.push(...result.items);
      } catch {}
    }

    if (auditedRepoCount === 0) {
      lastReport = null;
      return null;
    }

    allItems.sort(
      (a, b) =>
        entryIssuePriority(b.entry, b.prunable) -
          entryIssuePriority(a.entry, a.prunable) ||
        a.entry.path.localeCompare(b.entry.path),
    );

    lastReport = Object.freeze({
      schemaVersion: 1 as const,
      observedAt: input.observedAt,
      readOnly: true as const,
      totalWorktrees: allItems.length,
      dirtyCount,
      staleCount,
      lockedCount,
      entries: Object.freeze(allItems.map((item) => item.entry)),
    });
    return lastReport;
  }

  return Object.freeze({
    auditIfDue,
    getLastReport: () => lastReport,
    getResolvedReposRoot: () => getReposRoot(),
  });
}
