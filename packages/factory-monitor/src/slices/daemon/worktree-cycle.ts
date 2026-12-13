import { Worker } from "node:worker_threads";
import type {
  CollectorErrorEntry,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import {
  createLocalWorktreeCollector,
  type LocalWorktreeAuditInput,
  type LocalWorktreeCollectorOptions,
} from "./local-worktree-collector.ts";
import type { MonitorDaemonOptions } from "./monitor-config.ts";

function auditWorktrees(
  options: LocalWorktreeCollectorOptions,
  input: LocalWorktreeAuditInput,
) {
  return new Promise<WorktreeAuditReport | null>((resolve, reject) => {
    const worker = new Worker(
      new URL("./worktree-worker.ts", import.meta.url),
      { workerData: { options, input } },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`Worktree audit exited before reporting (${code})`)),
    );
  });
}

export function createWorktreeCycle(options: MonitorDaemonOptions) {
  const worktreeIntervalCycles = Math.max(
    1,
    options.worktreeAuditIntervalCycles ?? 15,
  );
  const nowMs = options.nowMs ?? Date.now;
  const auditOptions = {
    ...(options.reposRoot ? { reposRoot: options.reposRoot } : {}),
    ...(options.staleDays !== undefined
      ? { staleDays: options.staleDays }
      : {}),
    auditIntervalCycles: worktreeIntervalCycles,
  };
  const worktreeCollector = createLocalWorktreeCollector({
    ...auditOptions,
    nowMs,
    ...(options.runGit ? { runGit: options.runGit } : {}),
    ...(options.resolveGhqRoot
      ? { resolveGhqRoot: options.resolveGhqRoot }
      : {}),
  });

  let report: WorktreeAuditReport | null = null;
  return async (
    input: LocalWorktreeAuditInput,
    errors: CollectorErrorEntry[],
  ) => {
    if ((input.cycleCount - 1) % worktreeIntervalCycles !== 0) return report;
    try {
      report =
        options.runGit || options.resolveGhqRoot || options.nowMs
          ? worktreeCollector.auditIfDue(input)
          : await auditWorktrees(auditOptions, {
              ...input,
              targets: input.targets.map(({ owner, repo }) => ({
                owner,
                repo,
              })),
            });
    } catch {
      report = null;
      errors.push({ repository: "*", message: "Worktree audit unavailable" });
    }
    return report;
  };
}
