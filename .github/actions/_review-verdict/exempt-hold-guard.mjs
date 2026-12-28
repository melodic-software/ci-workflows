import { isPositiveInt } from "./merge-queue.mjs";

const NONPASS_ARTIFACT_PREFIX = "automation-review-nonpass-state-";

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
  const artifacts = listRunArtifacts(gh, options, run.id);
  if (artifacts.some((a) => !a.expired && String(a.name ?? "") === expectedNonPass)) {
    throw new Error(`review run (${runUrl}) ended in non-pass state`);
  }
  if (!options.verdictBotLogin || !isPositiveInt(options.verdictBotId)) {
    return;
  }
  const commentEval = readVerdictComment({
    gh,
    options,
    prNumber,
    headSha,
    verdictCheck,
    exempt: true,
  });
  if (commentEval.status !== "missing" && commentEval.status !== "valid") {
    throw new Error(`review run (${runUrl}) sticky verdict comment invalid: ${commentEval.status}`);
  }
}
