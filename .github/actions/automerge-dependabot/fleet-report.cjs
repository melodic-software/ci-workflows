// @ts-check
"use strict";

/** @import { ActionCore, MergePlan, RepositoryTarget } from "./types.ts" */

/** @param {{ core: ActionCore, repository: string, counts: MergePlan["counts"], dryRun: boolean }} report */
async function reportCounts({ core, repository, counts, dryRun }) {
  const { queued, skipped, failed } = counts;
  core.info(
    `${repository}: ${queued} ${dryRun ? "would merge" : "merged or queued"}, ${skipped} left alone, ${failed} failed.`,
  );
  await core.summary
    .addRaw(
      `| Repository${dryRun ? " (dry run)" : ""} | ${dryRun ? "Would merge" : "Merged or queued"} | Left alone | Failed |\n| --- | --- | --- | --- |\n`,
    )
    .addRaw(`| ${repository} | ${queued} | ${skipped} | ${failed} |\n`)
    .write();
  if (failed > 0) {
    core.setFailed(`${repository}: ${failed} pull request(s) could not be handled.`);
  }
}

/** @param {ActionCore} core @param {RepositoryTarget} target */
function warnOfUncheckedPulls(core, { uncheckedPulls }) {
  if (uncheckedPulls.size === 0) return;
  core.warning(
    `Outdated bot threads of ${uncheckedPulls.size} pull request(s) stay open: the checks of their commits cannot be read.`,
  );
}

module.exports = { reportCounts, warnOfUncheckedPulls };
