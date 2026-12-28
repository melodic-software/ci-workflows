// @ts-check
import { isPositiveInt } from "./merge-queue.mjs";

const PASS_ARTIFACT_PREFIX = "automation-review-state-";
const NONPASS_ARTIFACT_PREFIX = "automation-review-nonpass-state-";

/**
 * @typedef {{
 *   readonly verdictBotLogin?: string;
 *   readonly verdictBotId?: number;
 * }} GuardOptions
 * @typedef {{
 *   readonly id: number;
 *   readonly run_attempt?: number;
 * }} GuardRun
 * @typedef {{
 *   readonly name?: unknown;
 *   readonly expired?: boolean;
 * }} GuardArtifact
 * @typedef {{
 *   readonly status: string;
 *   readonly provenance: string;
 * }} VerdictCommentResult
 * @typedef {(params: {
 *   readonly gh: unknown;
 *   readonly options: GuardOptions;
 *   readonly prNumber: number;
 *   readonly headSha: string;
 *   readonly verdictCheck: unknown;
 *   readonly exempt: boolean;
 * }) => VerdictCommentResult} ReadVerdictCommentFn
 * @typedef {(gh: unknown, options: GuardOptions, runId: number) => readonly GuardArtifact[]} ListRunArtifactsFn
 */

/**
 * @param {{
 *   readonly readVerdictComment: ReadVerdictCommentFn;
 *   readonly gh: unknown;
 *   readonly options: GuardOptions;
 *   readonly prNumber: number;
 *   readonly headSha: string;
 *   readonly verdictCheck: unknown;
 *   readonly runUrl: string;
 *   readonly exempt: boolean;
 * }} params
 * @returns {string}
 */
export function verifyPassingCommentIfConfigured({
  readVerdictComment,
  gh,
  options,
  prNumber,
  headSha,
  verdictCheck,
  runUrl,
  exempt,
}) {
  if (!options.verdictBotLogin || !isPositiveInt(options.verdictBotId)) {
    return "fresh";
  }
  const commentEval = readVerdictComment({
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    exempt,
  });
  if (commentEval.status !== "valid") {
    throw new Error(`review run (${runUrl}) sticky verdict comment invalid: ${commentEval.status}`);
  }
  return commentEval.provenance;
}

/**
 * @param {{
 *   readonly listRunArtifacts: ListRunArtifactsFn;
 *   readonly readVerdictComment: ReadVerdictCommentFn;
 *   readonly gh: unknown;
 *   readonly options: GuardOptions;
 *   readonly run: GuardRun;
 *   readonly prNumber: number;
 *   readonly headSha: string;
 *   readonly verdictCheck: unknown;
 *   readonly runUrl: string;
 * }} params
 * @returns {void}
 */
export function assertExemptRunNotHeld({
  listRunArtifacts,
  readVerdictComment,
  gh,
  options,
  run,
  prNumber,
  headSha,
  verdictCheck,
  runUrl,
}) {
  const attempt = Number(run.run_attempt ?? 1) || 1;
  const expectedNonPass = `${NONPASS_ARTIFACT_PREFIX}${prNumber}-${run.id}-${attempt}`;
  const expectedPass = `${PASS_ARTIFACT_PREFIX}${prNumber}-${run.id}-${attempt}`;
  const artifacts = listRunArtifacts(gh, options, run.id);
  if (artifacts.some((a) => !a.expired && String(a.name ?? "") === expectedNonPass)) {
    throw new Error(`review run (${runUrl}) ended in non-pass state`);
  }
  if (artifacts.some((a) => !a.expired && String(a.name ?? "") === expectedPass)) {
    return;
  }
  if (!options.verdictBotLogin || !isPositiveInt(options.verdictBotId)) {
    throw new Error(
      `review run (${runUrl}) has no pass artifact or configured verdict bot to prove an exempt run was not held`,
    );
  }
  const commentEval = readVerdictComment({
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    exempt: true,
  });
  if (commentEval.status !== "valid") {
    throw new Error(`review run (${runUrl}) sticky verdict comment invalid: ${commentEval.status}`);
  }
}
