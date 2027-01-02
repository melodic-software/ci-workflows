import { PREVIEW_TARGET_KINDS } from "#automation-core/capabilities/preview-deploy";

import { budgetedClient } from "../_shared/github-rest.mjs";

const LOOKUP_TIMEOUT_MS = 15_000;
const DELETED_ISSUE_STATUS = 410;

export async function readTarget({ targetNumber, repository, env, fetchImpl }) {
  const call = budgetedClient(env, {
    fetchImpl: (url, init) =>
      fetchImpl(url, { ...init, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) }),
  });
  const target = await call("GET", `/repos/${repository}/issues/${targetNumber}`).catch((error) => {
    if (error.status === DELETED_ISSUE_STATUS) return null;
    throw error;
  });
  if (target === null) return null;
  const isPullRequest = (target.pull_request ?? null) !== null;
  return {
    kind: isPullRequest ? PREVIEW_TARGET_KINDS.pullRequest : PREVIEW_TARGET_KINDS.issue,
    closedAt: target.closed_at ?? null,
  };
}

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

  const target = await readTarget({ targetNumber, repository, env, fetchImpl });
  if (target === null) {
    throw new Error(`Preview target #${targetNumber} does not exist in ${repository}`);
  }
  return target.kind;
}
