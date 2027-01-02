import type { PrTextRules } from "#shared/text-rules/index.ts";

import { type AdHocCapability, type AdHocMode, isAdHocPrMode } from "./ad-hoc-context.ts";
import { type AdHocGaps, type AgentStop, findGaps, NO_GAPS } from "./ad-hoc-gaps.ts";
import {
  type AdHocStructuredOutput,
  allChecksPassed,
  type BenchmarkGateEvaluation,
} from "./ad-hoc-output.ts";
import { findExcludedPatchPaths, inspectPatchPaths } from "./ad-hoc-patch.ts";

export type AdHocPushStatus =
  "not-applicable" | "pushed" | "not-pushed" | "failed" | "skipped" | "pr-mint-skipped";

export interface EvaluateAdHocResultInput extends AgentStop {
  readonly textRules: PrTextRules;
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold?: boolean | undefined;
  readonly rawOutput: unknown;
  readonly hasNonEmptyPatch: boolean;
  readonly patchText?: string | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly pushStatus?: AdHocPushStatus | undefined;
  readonly rejectedReason?: string | undefined;
  readonly omission?: string | undefined;
}

export const AD_HOC_RESULT_SCHEMA_VERSION = 3;

export type AdHocOutcome =
  | "changes-proposed"
  | "changes-unverified"
  | "changes-unfinished"
  | "clean"
  | "findings-reported"
  | "skipped"
  | "refused"
  | "failed";

export function isFailedAdHocRun(result: {
  readonly outcome: string;
  readonly publishBlockedReason: string;
}): boolean {
  return (
    result.outcome === "failed" ||
    result.outcome === "changes-unfinished" ||
    result.publishBlockedReason !== ""
  );
}

interface AdHocPublication {
  readonly outcome: AdHocOutcome;
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
  readonly publishNextStep: string;
  readonly gaps: AdHocGaps;
}

export const READ_LOGS = "Read the log of the job that failed, then start the run again.";
const APPLY_BY_HAND =
  "Apply the patch of the run, check the change, and open the pull request yourself, or start the run again.";

function blocked(
  outcome: AdHocOutcome,
  publishBlockedReason: string,
  publishNextStep: string,
): AdHocPublication {
  return { outcome, shouldPublishPr: false, publishBlockedReason, publishNextStep, gaps: NO_GAPS };
}

function unpublished(outcome: AdHocOutcome): AdHocPublication {
  return blocked(outcome, "", "");
}

function published(gaps: AdHocGaps, wasStopped: boolean): AdHocPublication {
  const gapCount = gaps.unfinished.length + gaps.failed.length + gaps.unverified.length;
  const finished = gapCount > 0 ? "changes-unverified" : "changes-proposed";
  return {
    outcome: wasStopped ? "changes-unfinished" : finished,
    shouldPublishPr: true,
    publishBlockedReason: "",
    publishNextStep: "",
    gaps,
  };
}

function findStop(
  { agentOutcome, failureClass }: AgentStop,
  output: AdHocStructuredOutput | null,
): AdHocPublication | undefined {
  if (agentOutcome === "success" && output) return undefined;
  const failure = failureClass ? ` (${failureClass})` : "";
  const reason =
    agentOutcome === "success"
      ? "invalid or missing structured output"
      : `agent stage outcome was ${agentOutcome || "unknown"}${failure}`;
  return blocked("failed", reason, READ_LOGS);
}

function resolveWithoutPatch(output: AdHocStructuredOutput): AdHocPublication {
  if (output.status === "clean") return unpublished("clean");
  if (output.status === "changes-proposed") {
    return blocked(
      "failed",
      "the agent reported a change, but the exported patch is empty",
      "Read the report of the run, then start the run again.",
    );
  }
  return blocked(
    output.status,
    `the agent reported ${output.status} and proposed no change`,
    "Read the report of the run, then decide what to change.",
  );
}

function findPolicyStop(input: EvaluateAdHocResultInput): AdHocPublication | undefined {
  if (input.agentOutcome !== "success" && input.failureClass === "policy-denied") {
    return blocked("failed", "the agent broke a rule of its sandbox (policy-denied)", READ_LOGS);
  }
  const excludePaths = input.excludePaths ?? [];
  if (excludePaths.length > 0 && inspectPatchPaths(input.patchText ?? "").unparsedBlocks > 0) {
    return blocked(
      "failed",
      "exported patch contains unparsable diff header(s); exclude_paths failed closed",
      APPLY_BY_HAND,
    );
  }
  const excludedHits = findExcludedPatchPaths(input.patchText ?? "", excludePaths);
  if (excludedHits.length > 0) {
    return blocked(
      "failed",
      `exported patch modifies excluded path(s): ${excludedHits.join(", ")}`,
      "Start the run again with instructions that avoid these paths, or change exclude_paths.",
    );
  }
  return undefined;
}

function findPushStop(pushStatus: AdHocPushStatus | undefined): AdHocPublication | undefined {
  if (pushStatus === "failed") {
    return blocked("failed", "branch push job failed or patch was rejected", READ_LOGS);
  }
  if (pushStatus === "pr-mint-skipped") {
    return blocked(
      "skipped",
      "the branch was pushed, but the pull request token was skipped or unavailable",
      "Open the pull request from the pushed branch.",
    );
  }
  if (pushStatus === "not-pushed" || pushStatus === "skipped") {
    return blocked(
      "skipped",
      "the branch was not pushed (broker disabled or kill switch active)",
      "Turn the lane token broker on, then start the run again.",
    );
  }
  return undefined;
}

function findReadinessStop(
  output: AdHocStructuredOutput,
  benchmarkGate: BenchmarkGateEvaluation,
  omission: string | undefined,
): AdHocPublication | undefined {
  if (omission) {
    return blocked("failed", `a part of the change is missing: ${omission}`, APPLY_BY_HAND);
  }
  if (output.status !== "changes-proposed") {
    return blocked(
      "failed",
      `the agent reported ${output.status} but exported a change`,
      APPLY_BY_HAND,
    );
  }
  if (output.remaining_work.length > 0) {
    return blocked("failed", "the agent reported work that is left to do", APPLY_BY_HAND);
  }
  if (!allChecksPassed(output)) {
    return blocked(
      "failed",
      "mode pr needs at least one check, and every check must pass",
      `${APPLY_BY_HAND} Mode draft-pr publishes a change whose checks did not pass.`,
    );
  }
  return benchmarkGate.passed ? undefined : blocked("failed", benchmarkGate.reason, APPLY_BY_HAND);
}

function resolveReportOutcome(mode: AdHocMode, output: AdHocStructuredOutput): AdHocOutcome {
  const isUnverifiedClean =
    mode === "verify" && output.status === "clean" && !allChecksPassed(output);
  return output.status === "changes-proposed" || isUnverifiedClean
    ? "findings-reported"
    : output.status;
}

export function resolveOutcomeAndPublish(
  input: EvaluateAdHocResultInput,
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): AdHocPublication {
  if (input.rejectedReason) {
    return blocked(
      "failed",
      `Nothing was pushed: ${input.rejectedReason}`,
      "Start the run again with instructions that avoid the finding.",
    );
  }
  const keepsUnprovenChange = input.mode === "draft-pr" && input.hasNonEmptyPatch;
  const stop = findStop(input, output);
  if (stop && !keepsUnprovenChange) return stop;
  if (output && !isAdHocPrMode(input.mode)) {
    return unpublished(resolveReportOutcome(input.mode, output));
  }
  if (output && !input.hasNonEmptyPatch) return resolveWithoutPatch(output);
  const notReady =
    output && input.mode === "pr"
      ? findReadinessStop(output, benchmarkGate, input.omission)
      : undefined;
  return (
    notReady ??
    findPolicyStop(input) ??
    findPushStop(input.pushStatus) ??
    published(findGaps(input, output, benchmarkGate, input.omission), stop !== undefined)
  );
}
