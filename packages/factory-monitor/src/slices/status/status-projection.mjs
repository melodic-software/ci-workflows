/**
 * Pure multi-repo fleet status projection and `--json` / `--pretty` renderer.
 * Zero I/O.
 */

import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.mjs";
import { reduceWatchPrState } from "../watch-pr/index.mjs";

/** @typedef {import("../../shared/types.js").FleetStatusReport} FleetStatusReport */
/** @typedef {import("../../shared/types.js").RepoFleetStatus} RepoFleetStatus */
/** @typedef {import("../../shared/types.js").RepoSnapshotInput} RepoSnapshotInput */

/**
 * Project multi-repo snapshots into a deterministic `FleetStatusReport`.
 * @param {readonly RepoSnapshotInput[]} repoSnapshots
 * @param {{ readonly observedAt?: string }} [options]
 * @returns {FleetStatusReport}
 */
export function computeFleetStatus(repoSnapshots, options = {}) {
  const observedAt =
    options.observedAt ??
    repoSnapshots[0]?.observedAt ??
    new Date().toISOString();

  /** @type {RepoFleetStatus[]} */
  const repositories = [];
  let totalPrs = 0;
  let readyPrs = 0;
  let waitingPrs = 0;
  let blockedPrs = 0;
  let ciRegressions = 0;
  let ownerGatePendingPrs = 0;

  const sorted = [...repoSnapshots].sort((a, b) =>
    `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
  );

  for (const snap of sorted) {
    const state = reduceWatchPrState(null, snap.prs, snap.observedAt);
    const verdicts = state.frontier.verdicts;
    const readyCount = verdicts.filter((v) => v.status === "READY").length;
    const waitingCount = verdicts.filter((v) => v.status === "WAITING").length;
    const blockedCount = verdicts.filter((v) => v.status === "BLOCKED").length;
    totalPrs += verdicts.length;
    readyPrs += readyCount;
    waitingPrs += waitingCount;
    blockedPrs += blockedCount;
    ciRegressions += state.ciRegressions.length;
    ownerGatePendingPrs += state.ownerGatePendingPrs.length;

    repositories.push(
      Object.freeze({
        repository: `${snap.owner}/${snap.repo}`,
        observedAt: snap.observedAt,
        prCount: verdicts.length,
        readyCount,
        waitingCount,
        blockedCount,
        frontierPr: state.frontier.frontierPr,
        ciRegressions: state.ciRegressions,
        ownerGatePendingPrs: state.ownerGatePendingPrs,
        openReadyIssues: snap.openReadyIssues ?? 0,
        activeWipSlots: snap.activeWipSlots ?? 0,
        maxConcurrent: snap.maxConcurrent ?? 4,
        verdicts,
      }),
    );
  }

  return Object.freeze({
    schemaVersion: 1,
    observedAt,
    summary: Object.freeze({
      repoCount: repositories.length,
      totalPrs,
      readyPrs,
      waitingPrs,
      blockedPrs,
      ciRegressions,
      ownerGatePendingPrs,
    }),
    repositories: Object.freeze(repositories),
  });
}

/**
 * Render `FleetStatusReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 * @param {FleetStatusReport} report
 * @param {{ readonly pretty?: boolean; readonly ndjson?: boolean }} [options]
 * @returns {string}
 */
export function renderStatusOutput(report, options = {}) {
  if (!options.pretty) {
    return formatSchemaJson(
      { kind: "status", ...report },
      { ndjson: Boolean(options.ndjson) },
    );
  }
  const lines = [
    "### Multi-Repo Factory Status",
    "",
    `Observed: \`${report.observedAt}\` | Repos: \`${report.summary.repoCount}\` | PRs: \`${report.summary.totalPrs}\` (\`${report.summary.readyPrs}\` ready, \`${report.summary.waitingPrs}\` waiting, \`${report.summary.blockedPrs}\` blocked)`,
    "",
    "| Repository | PRs | Frontier | Ready / Wait / Blocked | CI Regressions | WIP Slots |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const repo of report.repositories) {
    const frontier = repo.frontierPr === null ? "clear" : `#${repo.frontierPr}`;
    lines.push(
      `| ${escapeTableCell(repo.repository)} | ${repo.prCount} | ${frontier} | ${repo.readyCount} / ${repo.waitingCount} / ${repo.blockedCount} | ${repo.ciRegressions.length} | ${repo.activeWipSlots}/${repo.maxConcurrent} |`,
    );
  }
  if (report.repositories.length === 0) {
    lines.push("| _none_ | 0 | n/a | 0 / 0 / 0 | 0 | 0/0 |");
  }
  return `${lines.join("\n")}\n`;
}
