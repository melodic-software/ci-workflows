import fs from "node:fs";
import process from "node:process";

import { stripBiDiControlChars } from "../../packages/automation-core/src/shared/presentation/sanitizer.ts";
import { redactSensitiveTokens } from "../../packages/automation-core/src/shared/runtime/token-redaction.ts";

export const PR_AUTO_MERGE_STATE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      isInMergeQueue
      autoMergeRequest {
        mergeMethod
      }
    }
  }
}`;

export const ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid }) {
    pullRequest {
      id
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}`;

function sanitizeLogText(value, maxLen = 300) {
  const line = stripBiDiControlChars(String(value || "")).replace(
    /[\r\n]+/gu,
    " ",
  );
  return redactSensitiveTokens(line).trim().slice(0, maxLen);
}

function logWarning(core, message) {
  if (typeof core?.warning === "function") {
    core.warning(message);
  } else if (typeof core?.info === "function") {
    core.info(`Warning: ${message}`);
  }
}

function logInfo(core, message) {
  if (typeof core?.info === "function") {
    core.info(message);
  }
}

function readSnapshotFromPayloadFile(payloadFile, snapshotPrAutoMergeState) {
  const cleanPath = String(payloadFile || "").trim();
  if (!cleanPath || !fs.existsSync(cleanPath)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(cleanPath, "utf8"));
  return snapshotPrAutoMergeState(raw);
}

export async function fetchLivePrAutoMergeState({ github, context, prNumber }) {
  const { snapshotPrAutoMergeState } = await import("#automation-core");
  const data = await github.graphql(PR_AUTO_MERGE_STATE_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: prNumber,
  });
  return snapshotPrAutoMergeState(data?.repository?.pullRequest);
}

export async function resolvePrePushAutoMergeState({
  github,
  context,
  core,
  env = process.env,
}) {
  const { snapshotPrAutoMergeState } = await import("#automation-core");
  const prNumber = Number.parseInt(String(env.PR_NUMBER || "").trim(), 10);
  if (
    Number.isInteger(prNumber) &&
    prNumber > 0 &&
    typeof github?.graphql === "function" &&
    context?.repo?.owner &&
    context?.repo?.repo
  ) {
    try {
      return await fetchLivePrAutoMergeState({ github, context, prNumber });
    } catch (error) {
      logWarning(
        core,
        `Could not read live merge-queue/auto-merge state for PR #${prNumber}; falling back to collected snapshot: ${sanitizeLogText(error?.message || error)}`,
      );
    }
  }
  try {
    const fromPayload = readSnapshotFromPayloadFile(
      env.EVAL_PAYLOAD_FILE,
      snapshotPrAutoMergeState,
    );
    if (fromPayload) {
      return fromPayload;
    }
  } catch (error) {
    logWarning(
      core,
      `Could not read auto-merge snapshot from payload file: ${sanitizeLogText(error?.message || error)}`,
    );
  }
  return snapshotPrAutoMergeState(null);
}

export async function rearmPullRequestAutoMerge({
  github,
  core,
  state,
  newHeadOid,
}) {
  const { planAutoMergeRearm, rearmAutoMergeAfterPush } = await import(
    "#automation-core"
  );
  if (!state?.autoMergeEnabled) {
    return {
      outcome: "skipped",
      reason: "Auto-merge was not enabled prior to push",
    };
  }
  const plan = planAutoMergeRearm({ state, newHeadOid });
  if (!plan.shouldRearm) {
    logWarning(
      core,
      `Skipped re-arming auto-merge after unblock push: ${sanitizeLogText(plan.reason)}`,
    );
    return { outcome: "skipped", reason: plan.reason };
  }
  if (typeof github?.graphql !== "function") {
    const warning = "GitHub GraphQL client unavailable for auto-merge re-arm";
    logWarning(
      core,
      `Failed to re-arm auto-merge after unblock push: ${warning}`,
    );
    return {
      outcome: "failed",
      pullRequestId: plan.pullRequestId,
      mergeMethod: plan.mergeMethod,
      expectedHeadOid: plan.expectedHeadOid,
      warning,
    };
  }
  const result = await rearmAutoMergeAfterPush({
    state,
    newHeadOid,
    port: {
      async enableAutoMerge({ pullRequestId, mergeMethod, expectedHeadOid }) {
        const res = await github.graphql(
          ENABLE_PULL_REQUEST_AUTO_MERGE_MUTATION,
          {
            pullRequestId,
            mergeMethod,
            expectedHeadOid,
          },
        );
        return {
          enabledAt:
            res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest
              ?.enabledAt ?? undefined,
          mergeMethod:
            res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest
              ?.mergeMethod ?? undefined,
        };
      },
    },
  });
  if (result.outcome === "rearmed") {
    logInfo(
      core,
      `Re-armed pull request auto-merge (${result.mergeMethod}) on head ${result.expectedHeadOid.slice(0, 7)}.`,
    );
  } else if (result.outcome === "failed") {
    logWarning(
      core,
      `Failed to re-arm pull request auto-merge (${result.mergeMethod}) on head ${result.expectedHeadOid.slice(0, 7)} (pushed commit preserved): ${sanitizeLogText(result.warning)}`,
    );
  }
  return result;
}

export async function snapshotUnblockAutoMerge({
  github,
  context,
  core,
  env = process.env,
}) {
  const prNumber = Number.parseInt(String(env.PR_NUMBER || "").trim(), 10);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    core.setOutput("in-merge-queue", "false");
    core.setOutput("pr-node-id", "");
    core.setOutput("auto-merge-enabled", "false");
    core.setOutput("auto-merge-method", "");
    return;
  }
  try {
    const state = await fetchLivePrAutoMergeState({
      github,
      context,
      prNumber,
    });
    core.setOutput("in-merge-queue", String(state.isInMergeQueue));
    core.setOutput("pr-node-id", state.pullRequestId);
    core.setOutput("auto-merge-enabled", String(state.autoMergeEnabled));
    core.setOutput("auto-merge-method", state.mergeMethod || "");
    if (state.isInMergeQueue) {
      logInfo(
        core,
        `PR #${prNumber} is already in the merge queue; skipping unblock push to avoid merge-queue eviction.`,
      );
    }
  } catch (error) {
    logWarning(
      core,
      `Could not read live merge-queue/auto-merge state for PR #${prNumber}: ${sanitizeLogText(error?.message || error)}`,
    );
    core.setOutput("in-merge-queue", "false");
    core.setOutput("pr-node-id", "");
    core.setOutput("auto-merge-enabled", "false");
    core.setOutput("auto-merge-method", "");
  }
}

export async function rearmUnblockAutoMerge({
  github,
  core,
  env = process.env,
}) {
  const { snapshotPrAutoMergeState } = await import("#automation-core");
  const state = snapshotPrAutoMergeState({
    pullRequestId: String(env.PR_NODE_ID || "").trim(),
    isInMergeQueue: false,
    autoMergeEnabled: String(env.AUTO_MERGE_ENABLED || "").trim() === "true",
    autoMergeMethod: String(env.AUTO_MERGE_METHOD || "").trim(),
  });
  const result = await rearmPullRequestAutoMerge({
    github,
    core,
    state,
    newHeadOid: String(env.NEW_HEAD_SHA || "").trim(),
  });
  core.setOutput("auto-merge-rearmed", String(result.outcome === "rearmed"));
}
