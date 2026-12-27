import process from "node:process";

import {
  rearmPullRequestAutoMerge,
  resolvePrePushAutoMergeState,
} from "./automation-unblock-automerge.mjs";
import { sanitizeFallback } from "./automation-unblock-text.mjs";

const STALE_BASE_VERDICT_EVAL_STATUS = Object.freeze({
  "exit-synced": "unblocked",
  "escalate-conflict": "needs-session",
  "exit-no-work": "skipped",
});

function setStaleBaseOutputs(core, values) {
  core.setOutput("stale-base-outcome", values.outcome);
  core.setOutput("stale-base-verdict", values.verdict);
  core.setOutput("stale-base-commit-sha", values.commitSha || "");
  core.setOutput("stale-base-message", values.message || "");
}

export async function syncStaleBaseBranch({ github, context, core, env = process.env }) {
  const rawPlan = String(env.STALE_BASE_PLAN_JSON || "").trim();
  const plan = rawPlan ? JSON.parse(rawPlan) : null;
  if (typeof plan?.shouldMerge !== "boolean" || !plan.shouldMerge) {
    setStaleBaseOutputs(core, {
      outcome: "skipped",
      verdict: "proceed-to-agent",
    });
    return;
  }
  const { createOctokitBranchMergePort, executeStaleBaseMerge } = await import("#automation-core");
  const prePushAutoMerge = await resolvePrePushAutoMergeState({
    github,
    context,
    core,
    env,
  });
  if (prePushAutoMerge.isInMergeQueue) {
    const skipMsg = "Skipped stale-base merge because PR is already in the merge queue.";
    setStaleBaseOutputs(core, {
      outcome: "skipped",
      verdict: "exit-no-work",
      message: skipMsg,
    });
    core.info(skipMsg);
    return;
  }
  const port = createOctokitBranchMergePort(github.rest.repos);
  const { result, verdict } = await executeStaleBaseMerge({
    plan,
    owner: context.repo.owner,
    repo: context.repo.repo,
    port,
  });
  if (result.outcome === "merged" && prePushAutoMerge.autoMergeEnabled) {
    await rearmPullRequestAutoMerge({
      github,
      core,
      state: prePushAutoMerge,
      newHeadOid: result.commitSha,
    });
  }
  setStaleBaseOutputs(core, {
    outcome: result.outcome,
    verdict: verdict.action,
    commitSha: result.outcome === "merged" ? result.commitSha : "",
    message: result.outcome === "conflict" ? sanitizeFallback(result.message, 300) : "",
  });
  core.info(
    `Stale-base merge (${plan.sourceRef} -> ${plan.targetBranch}): outcome=${result.outcome}, verdict=${verdict.action}`,
  );
}

function normalizeResolutionField(value) {
  return String(value ?? "").trim();
}

function parseResolutionPayload(rawJson) {
  if (!rawJson) {
    return {};
  }
  const parsed = JSON.parse(rawJson);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("RESOLUTION_JSON must be a JSON object");
  }
  return parsed;
}

export function computeUnblockResolution({
  unblockEligible = "",
  unblockStatus = "",
  unblockShouldEscalate = "",
  unblockDeterministicOnly = "",
  mintSkipStatus = "",
  staleBaseOutcome = "",
  staleBaseVerdict = "",
  deterministicFixVerdict = "",
} = {}) {
  const mintSkipped = normalizeResolutionField(mintSkipStatus) === "skipped-kill-switch";
  const staleBaseFailed = normalizeResolutionField(staleBaseOutcome) === "failure";
  const deterministicOnly = normalizeResolutionField(unblockDeterministicOnly) === "true";
  const deterministicVerdict = normalizeResolutionField(deterministicFixVerdict);
  const verdict =
    deterministicVerdict === "exit-synced"
      ? "exit-synced"
      : normalizeResolutionField(staleBaseVerdict);
  const isTerminalVerdict = Object.hasOwn(STALE_BASE_VERDICT_EVAL_STATUS, verdict);

  const eligible =
    normalizeResolutionField(unblockEligible) === "true" &&
    !mintSkipped &&
    !staleBaseFailed &&
    !isTerminalVerdict &&
    !deterministicOnly;

  let evalStatus = normalizeResolutionField(unblockStatus);
  if (mintSkipped) {
    evalStatus = "skipped";
  } else if (staleBaseFailed) {
    evalStatus = "push-failed";
  } else if (isTerminalVerdict) {
    evalStatus = STALE_BASE_VERDICT_EVAL_STATUS[verdict];
  } else if (deterministicOnly) {
    evalStatus = "skipped";
  }

  const shouldEscalate =
    !mintSkipped &&
    (verdict === "escalate-conflict" || normalizeResolutionField(unblockShouldEscalate) === "true");
  const shouldPublish =
    !mintSkipped && (eligible || shouldEscalate || staleBaseFailed || verdict === "exit-synced");

  return { eligible, evalStatus, shouldEscalate, shouldPublish };
}

export async function finalizeUnblockResolution({ core, env = process.env }) {
  const payload = parseResolutionPayload(String(env.RESOLUTION_JSON || "").trim());
  const resolution = computeUnblockResolution({
    unblockEligible: payload.unblockEligible ?? env.UNBLOCK_ELIGIBLE ?? "",
    unblockStatus: payload.unblockStatus ?? env.UNBLOCK_STATUS ?? "",
    unblockShouldEscalate: payload.unblockShouldEscalate ?? env.UNBLOCK_SHOULD_ESCALATE ?? "",
    unblockDeterministicOnly:
      payload.unblockDeterministicOnly ?? env.UNBLOCK_DETERMINISTIC_ONLY ?? "",
    mintSkipStatus: payload.mintSkipStatus ?? env.MINT_SKIP_STATUS ?? "",
    staleBaseOutcome: payload.staleBaseOutcome ?? env.STALE_BASE_OUTCOME ?? "",
    staleBaseVerdict: payload.staleBaseVerdict ?? env.STALE_BASE_VERDICT ?? "",
    deterministicFixVerdict: payload.deterministicFixVerdict ?? env.DETERMINISTIC_FIX_VERDICT ?? "",
  });
  core.setOutput("eligible", String(resolution.eligible));
  core.setOutput("eval-status", resolution.evalStatus);
  core.setOutput("should-escalate", String(resolution.shouldEscalate));
  core.setOutput("should-publish", String(resolution.shouldPublish));
}
