/**
 * Strictly read-only git worktree auditor.
 * Inspects `git worktree list --porcelain` and `git status --porcelain` without modifying any files or git state.
 */

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.mjs";

/** @typedef {import("../../shared/types.js").WorktreeAuditEntry} WorktreeAuditEntry */
/** @typedef {import("../../shared/types.js").WorktreeAuditReport} WorktreeAuditReport */

const DEFAULT_STALE_DAYS = 7;
const MS_PER_DAY = 86_400_000;

/**
 * Parse `git worktree list --porcelain` output into raw worktree records.
 * @param {string} porcelainText
 */
export function parseWorktreeListPorcelain(porcelainText) {
  /** @type {Array<{ path: string; headSha: string; branch: string; detached: boolean; locked: boolean; prunable: boolean; bare: boolean }>} */
  const entries = [];
  /** @type {{ path: string; headSha: string; branch: string; detached: boolean; locked: boolean; prunable: boolean; bare: boolean } | null} */
  let current = null;

  const flush = () => {
    if (current?.path && !current.bare) {
      entries.push(current);
    }
    current = null;
  };

  for (const rawLine of porcelainText.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length).trim(),
        headSha: "",
        branch: "",
        detached: false,
        locked: false,
        prunable: false,
        bare: false,
      };
    } else if (current) {
      if (line.startsWith("HEAD ")) {
        current.headSha = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        current.branch = line
          .slice("branch ".length)
          .trim()
          .replace(/^refs\/heads\//u, "");
      } else if (line === "detached") {
        current.detached = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        current.locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        current.prunable = true;
      } else if (line === "bare") {
        current.bare = true;
      }
    }
  }
  flush();
  return entries;
}

/**
 * Default read-only git command runner. Only invokes read-only git inspection subcommands.
 * @param {string} cwd
 * @param {readonly string[]} args
 * @returns {string}
 */
function defaultGitRunner(cwd, args) {
  return execFileSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Audit worktrees in read-only mode (`readOnly: true`). Never mutates git state or disk.
 * @param {{
 *   readonly repoDir: string;
 *   readonly staleDays?: number;
 *   readonly nowMs?: number;
 *   readonly observedAt?: string;
 *   readonly runGit?: (cwd: string, args: readonly string[]) => string;
 *   readonly getMtimeMs?: (targetPath: string) => number | null;
 * }} options
 * @returns {WorktreeAuditReport}
 */
export function auditWorktrees(options) {
  const staleDays = Math.max(1, options.staleDays ?? DEFAULT_STALE_DAYS);
  const nowMs = options.nowMs ?? Date.now();
  const observedAt = options.observedAt ?? new Date(nowMs).toISOString();
  const runGit = options.runGit ?? defaultGitRunner;
  const getMtimeMs =
    options.getMtimeMs ??
    ((targetPath) => {
      try {
        return existsSync(targetPath) ? statSync(targetPath).mtimeMs : null;
      } catch {
        return null;
      }
    });

  const rawPorcelain = runGit(options.repoDir, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  const parsed = parseWorktreeListPorcelain(rawPorcelain);

  /** @type {WorktreeAuditEntry[]} */
  const entries = [];
  let dirtyCount = 0;
  let staleCount = 0;
  let lockedCount = 0;

  for (const item of parsed) {
    /** @type {string[]} */
    const reasons = [];
    let dirty = false;
    const exists = existsSync(item.path) || getMtimeMs(item.path) !== null;
    if (!exists || item.prunable) {
      reasons.push("missing or prunable worktree directory");
    } else {
      try {
        const statusOut = runGit(item.path, ["status", "--porcelain"]);
        dirty = statusOut.trim() !== "";
        if (dirty) reasons.push("uncommitted changes");
      } catch {
        reasons.push("git status unreadable");
      }
    }

    const mtimeMs = getMtimeMs(item.path);
    const ageDays =
      mtimeMs !== null ? Math.floor((nowMs - mtimeMs) / MS_PER_DAY) : 0;
    const stale = item.prunable || !exists || ageDays >= staleDays;
    if (stale) reasons.push(`stale (>=${staleDays}d or missing)`);
    if (item.detached) reasons.push("detached HEAD");
    if (item.locked) reasons.push("locked");

    if (dirty) dirtyCount += 1;
    if (stale) staleCount += 1;
    if (item.locked) lockedCount += 1;

    entries.push(
      Object.freeze({
        path: item.path,
        branch: item.branch || "(detached)",
        headSha: item.headSha,
        dirty,
        detached: item.detached,
        locked: item.locked,
        stale,
        reasons: Object.freeze(reasons),
      }),
    );
  }

  return Object.freeze({
    schemaVersion: 1,
    observedAt,
    readOnly: true,
    totalWorktrees: entries.length,
    dirtyCount,
    staleCount,
    lockedCount,
    entries: Object.freeze(entries),
  });
}

/**
 * Render `WorktreeAuditReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 * @param {WorktreeAuditReport} report
 * @param {{ readonly pretty?: boolean; readonly ndjson?: boolean }} [options]
 * @returns {string}
 */
export function renderWorktreeAuditOutput(report, options = {}) {
  if (!options.pretty) {
    return formatSchemaJson(
      { kind: "worktree-audit", ...report },
      { ndjson: Boolean(options.ndjson) },
    );
  }
  const lines = [
    "### Read-Only Worktree Audit",
    "",
    `Observed: \`${report.observedAt}\` | Total: \`${report.totalWorktrees}\` | Dirty: \`${report.dirtyCount}\` | Stale: \`${report.staleCount}\` | Locked: \`${report.lockedCount}\``,
    "",
    "| Path | Branch | Dirty | Detached | Locked | Stale | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of report.entries) {
    lines.push(
      `| \`${escapeTableCell(entry.path)}\` | \`${escapeTableCell(entry.branch)}\` | ${entry.dirty} | ${entry.detached} | ${entry.locked} | ${entry.stale} | ${escapeTableCell(entry.reasons.join("; ") || "clean")} |`,
    );
  }
  if (report.entries.length === 0) {
    lines.push("| _none_ | - | false | false | false | false | none |");
  }
  return `${lines.join("\n")}\n`;
}
