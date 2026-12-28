import { PREVIEW_TARGET_KINDS } from "#automation-core/capabilities/preview-deploy";

import { budgetedClient } from "../_shared/github-rest.mjs";

const LOOKUP_TIMEOUT_MS = 15_000;

export async function resolveTargetKind({
  requestedKind,
  targetNumber,
  eventPullRequestNumber,
  repository,
  env,
  fetchImpl,
}) {
  if (requestedKind !== null) return requestedKind;
  if (eventPullRequestNumber === String(targetNumber)) return PREVIEW_TARGET_KINDS.pullRequest;

  const call = budgetedClient(env, {
    fetchImpl: (url, init) =>
      fetchImpl(url, { ...init, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) }),
  });
  const target = await call("GET", `/repos/${repository}/issues/${targetNumber}`);
  if (target === null) {
    throw new Error(`Preview target #${targetNumber} does not exist in ${repository}`);
  }
  const isPullRequest = (target.pull_request ?? null) !== null;
  return isPullRequest ? PREVIEW_TARGET_KINDS.pullRequest : PREVIEW_TARGET_KINDS.issue;
}
