/**
 * Auto-merge eligibility and mutation planning subcommand (`evaluate-auto-merge`).
 */

import {
  evaluateAutoMergeEligibility,
  hasHumanHoldLabel,
  renderStageStepSummary,
} from "#automation-core";
import {
  buildPrEvaluationContext,
  isExplicitTrue,
  type ParsedEvalContext,
  READY_MERGE_STATE_STATUSES,
  toMergeMethod,
} from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

interface IneligibleMutationSignals {
  readonly parsed: ParsedEvalContext;
  readonly holdPresent: boolean;
  readonly verifyHold: boolean;
  readonly failingCheckCount: number;
  readonly missingCleanVerdict: boolean;
}

function hasExplicitDequeueReason(signals: IneligibleMutationSignals): boolean {
  if (signals.parsed.headBindingFailed) return false;
  return (
    signals.holdPresent ||
    signals.verifyHold ||
    signals.failingCheckCount > 0 ||
    signals.parsed.snapshot.mergeable === "CONFLICTING" ||
    signals.parsed.snapshot.reviewDecision === "CHANGES_REQUESTED" ||
    signals.parsed.snapshot.unresolvedThreads.length > 0
  );
}

function hasExplicitDisarmReason(signals: IneligibleMutationSignals): boolean {
  return (
    signals.holdPresent ||
    signals.verifyHold ||
    signals.parsed.hasStructuralBlock ||
    signals.parsed.snapshot.unresolvedThreads.length > 0 ||
    signals.failingCheckCount > 0 ||
    signals.missingCleanVerdict ||
    signals.parsed.snapshot.mergeable === "CONFLICTING" ||
    signals.parsed.snapshot.reviewDecision === "CHANGES_REQUESTED"
  );
}

export function handleEvaluateAutoMerge(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const parsed = buildPrEvaluationContext(payload);

  const mergeEnabled = isExplicitTrue(payload.mergeEnabled);
  const verifyHold = isExplicitTrue(payload.verifyHold);
  const pipelineOutcome = String(payload.pipelineOutcome ?? "");
  const cleanVerdictOnHeadSha =
    !verifyHold && (pipelineOutcome === "pass" || pipelineOutcome === "clean");
  const requireCleanVerdict =
    typeof payload.requireCleanVerdict === "boolean"
      ? payload.requireCleanVerdict
      : true;

  const eligibility = evaluateAutoMergeEligibility({
    snapshot: parsed.snapshot,
    labels: parsed.labels,
    cleanVerdictOnHeadSha,
    requireCleanVerdict,
    preferredMergeMethod: toMergeMethod(payload.mergeMethod),
    config,
  });

  const allBlockingReasons = [
    ...parsed.extraBlockingReasons,
    ...eligibility.blockingReasons,
  ];
  const isEligible = allBlockingReasons.length === 0;
  const holdPresent = hasHumanHoldLabel(parsed.labels);
  const canMutate =
    parsed.snapshot.state === "OPEN" && parsed.pullRequestId !== "";
  const signals: IneligibleMutationSignals = {
    parsed,
    holdPresent,
    verifyHold,
    failingCheckCount: eligibility.failingCheckNames.length,
    missingCleanVerdict: requireCleanVerdict && !cleanVerdictOnHeadSha,
  };
  const allowDequeue =
    canMutate && parsed.inMergeQueue && hasExplicitDequeueReason(signals);

  let status = "blocked";
  let shouldEnable = false;
  let shouldDisable = false;
  let shouldDequeue = false;
  let shouldEnqueue = false;
  let shouldMerge = false;

  if (!mergeEnabled) {
    shouldDequeue = allowDequeue;
    shouldDisable =
      canMutate &&
      parsed.autoMergeEnabledOnPr &&
      (!parsed.inMergeQueue || shouldDequeue);
    status = shouldDequeue
      ? "dequeue"
      : shouldDisable
        ? "disarm"
        : parsed.inMergeQueue
          ? "already-queued"
          : "skipped-disabled";
  } else if (isEligible) {
    if (parsed.inMergeQueue) {
      status = "already-queued";
    } else if (!canMutate) {
      status = "blocked";
      allBlockingReasons.push("Pull request GraphQL node id is missing");
    } else if (READY_MERGE_STATE_STATUSES.has(parsed.mergeStateStatus)) {
      if (parsed.mergeQueueEnabled) {
        status = "enqueue";
        shouldEnqueue = true;
      } else {
        status = "merge";
        shouldMerge = true;
      }
    } else if (parsed.autoMergeEnabledOnPr) {
      status = "already-armed";
    } else {
      status = "eligible";
      shouldEnable = true;
    }
  } else {
    shouldDequeue = allowDequeue;
    shouldDisable =
      canMutate &&
      parsed.autoMergeEnabledOnPr &&
      (!parsed.inMergeQueue || shouldDequeue) &&
      hasExplicitDisarmReason(signals);
    status = shouldDequeue
      ? "dequeue"
      : shouldDisable
        ? "disarm"
        : parsed.inMergeQueue
          ? "already-queued"
          : holdPresent
            ? "held"
            : "blocked";
  }

  const reason = !mergeEnabled
    ? "Auto-merge disabled in configuration or input"
    : allBlockingReasons.join("; ") || "All merge gates satisfied";

  const mutationVariables =
    shouldEnable || shouldEnqueue || shouldMerge
      ? {
          pullRequestId: parsed.pullRequestId,
          expectedHeadOid: parsed.normalizedHeadSha,
        }
      : shouldDequeue || shouldDisable
        ? { pullRequestId: parsed.pullRequestId }
        : null;

  const hasMutationStep =
    shouldEnable ||
    shouldDisable ||
    shouldDequeue ||
    shouldEnqueue ||
    shouldMerge;

  const summaryStatus =
    status === "already-armed" || status === "already-queued"
      ? "pass"
      : status === "held"
        ? "hold"
        : status === "blocked"
          ? "blocked"
          : "skip";

  return {
    outputs: {
      "result-json": JSON.stringify({
        ...eligibility,
        eligible: isEligible,
        blockingReasons: allBlockingReasons,
        status,
        reason,
        shouldEnable,
        shouldDisable,
        shouldDequeue,
        shouldEnqueue,
        shouldMerge,
        mutationVariables,
      }),
      "auto-merge-status": status,
      "should-enable": String(shouldEnable),
      "should-disable": String(shouldDisable),
      "should-dequeue": String(shouldDequeue),
      "should-enqueue": String(shouldEnqueue),
      "should-merge": String(shouldMerge),
      "auto-merge-reason": reason,
      "mutation-input-json": mutationVariables
        ? JSON.stringify(mutationVariables)
        : "",
    },
    summaryMarkdown: hasMutationStep
      ? ""
      : renderStageStepSummary({
          stageId: "auto-merge",
          status: summaryStatus,
          summary: `${status}: ${reason}`,
          detailsBody: `unresolvedThreads=${parsed.snapshot.unresolvedThreads.length}, pendingChecks=${eligibility.pendingCheckNames.length}, failingChecks=${eligibility.failingCheckNames.length}`,
        }),
  };
}
