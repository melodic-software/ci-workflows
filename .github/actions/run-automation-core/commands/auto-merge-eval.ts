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
import { pickFields } from "./payload.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

interface IneligibleMutationSignals {
  readonly parsed: ParsedEvalContext;
  readonly holdPresent: boolean;
  readonly verifyHold: boolean;
  readonly failingCheckCount: number;
  readonly missingCleanVerdict: boolean;
}

function canMutate(parsed: ParsedEvalContext): boolean {
  return parsed.snapshot.state === "OPEN" && parsed.pullRequestId !== "";
}

function hasBlockingSignal(signals: IneligibleMutationSignals): boolean {
  return (
    signals.holdPresent ||
    signals.verifyHold ||
    signals.failingCheckCount > 0 ||
    signals.parsed.snapshot.mergeable === "CONFLICTING" ||
    signals.parsed.snapshot.reviewDecision === "CHANGES_REQUESTED" ||
    signals.parsed.snapshot.unresolvedThreads.length > 0
  );
}

function hasExplicitDequeueReason(signals: IneligibleMutationSignals): boolean {
  return !signals.parsed.headBindingFailed && hasBlockingSignal(signals);
}

function hasExplicitDisarmReason(signals: IneligibleMutationSignals): boolean {
  return (
    hasBlockingSignal(signals) || signals.parsed.hasStructuralBlock || signals.missingCleanVerdict
  );
}

type AutoMergeStatus =
  | "already-armed"
  | "already-queued"
  | "blocked"
  | "dequeue"
  | "disarm"
  | "eligible"
  | "enqueue"
  | "held"
  | "merge"
  | "skipped-disabled";

interface AutoMergePlan {
  readonly status: AutoMergeStatus;
  readonly shouldEnable?: boolean;
  readonly shouldDisable?: boolean;
  readonly shouldDequeue?: boolean;
  readonly shouldEnqueue?: boolean;
  readonly shouldMerge?: boolean;
}

const SUMMARY_STATUSES: Readonly<Partial<Record<AutoMergeStatus, string>>> = {
  "already-armed": "pass",
  "already-queued": "pass",
  blocked: "blocked",
  held: "hold",
};

function planMerge(parsed: ParsedEvalContext): AutoMergePlan {
  if (parsed.inMergeQueue) return { status: "already-queued" };
  if (!canMutate(parsed)) return { status: "blocked" };
  if (READY_MERGE_STATE_STATUSES.has(parsed.mergeStateStatus)) {
    return parsed.mergeQueueEnabled
      ? { status: "enqueue", shouldEnqueue: true }
      : { status: "merge", shouldMerge: true };
  }
  return parsed.autoMergeEnabledOnPr
    ? { status: "already-armed" }
    : { status: "eligible", shouldEnable: true };
}

function planWithdrawal(
  signals: IneligibleMutationSignals,
  mayDisarm: boolean,
  idleStatus: AutoMergeStatus,
): AutoMergePlan {
  const { parsed } = signals;
  const mutable = canMutate(parsed);
  const shouldDequeue = mutable && parsed.inMergeQueue && hasExplicitDequeueReason(signals);
  const shouldDisable =
    mutable && parsed.autoMergeEnabledOnPr && (!parsed.inMergeQueue || shouldDequeue) && mayDisarm;
  if (shouldDequeue) return { status: "dequeue", shouldDequeue, shouldDisable };
  if (shouldDisable) return { status: "disarm", shouldDisable };
  return { status: parsed.inMergeQueue ? "already-queued" : idleStatus };
}

function buildMutationVariables(plan: AutoMergePlan, parsed: ParsedEvalContext) {
  const { pullRequestId } = parsed;
  if (plan.shouldEnable || plan.shouldEnqueue || plan.shouldMerge) {
    return { pullRequestId, expectedHeadOid: parsed.normalizedHeadSha };
  }
  return plan.shouldDequeue || plan.shouldDisable ? { pullRequestId } : null;
}

function readCleanVerdict(payload: Readonly<Record<string, unknown>>) {
  const verifyHold = isExplicitTrue(payload.verifyHold);
  const { requireCleanVerdict = true } = pickFields(payload, "boolean", ["requireCleanVerdict"]);
  const isClean = ["pass", "clean"].includes(String(payload.pipelineOutcome ?? ""));
  return { verifyHold, requireCleanVerdict, cleanVerdictOnHeadSha: !verifyHold && isClean };
}

export function handleEvaluateAutoMerge(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const parsed = buildPrEvaluationContext(payload);

  const mergeEnabled = isExplicitTrue(payload.mergeEnabled);
  const { verifyHold, requireCleanVerdict, cleanVerdictOnHeadSha } = readCleanVerdict(payload);

  const eligibility = evaluateAutoMergeEligibility({
    snapshot: parsed.snapshot,
    labels: parsed.labels,
    cleanVerdictOnHeadSha,
    requireCleanVerdict,
    preferredMergeMethod: toMergeMethod(payload.mergeMethod),
    config,
  });

  const allBlockingReasons = [...parsed.extraBlockingReasons, ...eligibility.blockingReasons];
  const isEligible = allBlockingReasons.length === 0;
  const holdPresent = hasHumanHoldLabel(parsed.labels);
  const signals: IneligibleMutationSignals = {
    parsed,
    holdPresent,
    verifyHold,
    failingCheckCount: eligibility.failingCheckNames.length,
    missingCleanVerdict: requireCleanVerdict && !cleanVerdictOnHeadSha,
  };

  let plan: AutoMergePlan;
  if (!mergeEnabled) {
    plan = planWithdrawal(signals, true, "skipped-disabled");
  } else if (isEligible) {
    plan = planMerge(parsed);
    if (plan.status === "blocked") {
      allBlockingReasons.push("Pull request GraphQL node id is missing");
    }
  } else {
    const mayDisarm = hasExplicitDisarmReason(signals);
    plan = planWithdrawal(signals, mayDisarm, holdPresent ? "held" : "blocked");
  }

  const reason = mergeEnabled
    ? allBlockingReasons.join("; ") || "All merge gates satisfied"
    : "Auto-merge disabled in configuration or input";
  const mutationVariables = buildMutationVariables(plan, parsed);
  const {
    status,
    shouldEnable = false,
    shouldDisable = false,
    shouldDequeue = false,
    shouldEnqueue = false,
    shouldMerge = false,
  } = plan;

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
      "mutation-input-json": mutationVariables ? JSON.stringify(mutationVariables) : "",
    },
    summaryMarkdown: mutationVariables
      ? ""
      : renderStageStepSummary({
          stageId: "auto-merge",
          status: SUMMARY_STATUSES[status] ?? "skip",
          summary: `${status}: ${reason}`,
          detailsBody: `unresolvedThreads=${parsed.snapshot.unresolvedThreads.length}, pendingChecks=${eligibility.pendingCheckNames.length}, failingChecks=${eligibility.failingCheckNames.length}`,
        }),
  };
}
