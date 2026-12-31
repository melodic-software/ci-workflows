import { type AdHocCapability, type AdHocMode, isAdHocPrMode } from "./ad-hoc-context.ts";
import { findExcludedPatchPaths, inspectPatchPaths } from "./ad-hoc-patch.ts";
import type { AdHocStructuredOutput, BenchmarkGateEvaluation } from "./ad-hoc-report.ts";

export type AdHocPushStatus =
  "not-applicable" | "pushed" | "not-pushed" | "failed" | "skipped" | "pr-mint-skipped";

export interface EvaluateAdHocResultInput {
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly hold?: boolean | undefined;
  readonly rawOutput: unknown;
  readonly hasNonEmptyPatch: boolean;
  readonly patchText?: string | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly agentOutcome: string;
  readonly openPrLimitReached?: boolean | undefined;
  readonly pushStatus?: AdHocPushStatus | undefined;
}

export type AdHocOutcome =
  "changes-proposed" | "clean" | "findings-reported" | "skipped" | "failed";

/**
 * In a pull request mode, `publishBlockedReason` is empty only when a pull request is to be
 * opened or there is nothing to change.
 */
interface AdHocPublication {
  readonly outcome: AdHocOutcome;
  readonly shouldPublishPr: boolean;
  readonly publishBlockedReason: string;
  readonly publishNextStep: string;
}

const READ_LOGS = "Read the log of the job that failed, then start the run again.";
const APPLY_BY_HAND =
  "Apply the patch of the run, check the change, and open the pull request yourself, or start the run again.";

function blocked(
  outcome: AdHocOutcome,
  publishBlockedReason: string,
  publishNextStep: string,
): AdHocPublication {
  return { outcome, shouldPublishPr: false, publishBlockedReason, publishNextStep };
}

function unpublished(outcome: AdHocOutcome): AdHocPublication {
  return blocked(outcome, "", "");
}

function resolveDraftPublishOutcome(
  input: EvaluateAdHocResultInput,
  output: AdHocStructuredOutput,
  benchmarkGate: BenchmarkGateEvaluation,
): AdHocPublication {
  if (input.openPrLimitReached) {
    return blocked(
      "skipped",
      "open PR cap reached for capability",
      "Merge or close an open pull request of this capability, then start the run again.",
    );
  }
  if (!input.hasNonEmptyPatch) {
    return blocked(
      "clean",
      "exported patch is empty",
      "Read the report of the run, then start the run again.",
    );
  }
  if (!output.verification_command || !output.verification_passed) {
    return blocked(
      "failed",
      "a verification_command and verification_passed=true are required",
      APPLY_BY_HAND,
    );
  }
  if (!benchmarkGate.passed) {
    return blocked("clean", benchmarkGate.reason, APPLY_BY_HAND);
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
  if (input.pushStatus === "failed") {
    return blocked("failed", "branch push job failed or patch was rejected", READ_LOGS);
  }
  if (input.pushStatus === "pr-mint-skipped") {
    return blocked(
      "skipped",
      "verified branch was pushed, but draft PR token mint was skipped or unavailable",
      "Open the pull request from the pushed branch.",
    );
  }
  if (input.pushStatus === "not-pushed" || input.pushStatus === "skipped") {
    return blocked(
      "skipped",
      "verified branch was not pushed (broker disabled or kill switch active)",
      "Turn the lane token broker on, then start the run again.",
    );
  }
  return {
    outcome: "changes-proposed",
    shouldPublishPr: true,
    publishBlockedReason: "",
    publishNextStep: "",
  };
}

export function resolveOutcomeAndPublish(
  input: EvaluateAdHocResultInput,
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): AdHocPublication {
  if (input.agentOutcome !== "success" || !output) {
    const reason =
      input.agentOutcome === "success"
        ? "invalid or missing structured output"
        : `agent stage outcome was ${input.agentOutcome || "unknown"}`;
    return blocked("failed", reason, READ_LOGS);
  }
  if (!isAdHocPrMode(input.mode)) {
    const unverifiedClean =
      input.mode === "verify" &&
      output.status === "clean" &&
      (!output.verification_passed || output.verification_command.trim() === "");
    const outcome =
      output.status === "changes-proposed" || unverifiedClean ? "findings-reported" : output.status;
    return unpublished(outcome);
  }
  if (output.status === "clean") return unpublished("clean");
  if (output.status !== "changes-proposed") {
    return blocked(
      output.status,
      `the agent reported ${output.status} and proposed no change`,
      "Read the report of the run, then decide what to change.",
    );
  }
  return resolveDraftPublishOutcome(input, output, benchmarkGate);
}
