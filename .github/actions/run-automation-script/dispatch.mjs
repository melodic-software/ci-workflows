import { fetchAdmissionState } from "../../scripts/automation-admission-ops.mjs";
import {
  fetchOpenArchitectureIssues,
  publishArchitectureProposals,
} from "../../scripts/automation-architecture-ops.mjs";
import { compensateInvestigationTracker } from "../../scripts/automation-investigation-failure.mjs";
import {
  checkOpenDependabotPrs,
  emitInvestigationEvents,
  postInvestigationComment,
  pruneInvestigationBranch,
  stageInvestigationContext,
  stageInvestigationFiles,
} from "../../scripts/automation-investigation-ops.mjs";
import { publishMutationReport } from "../../scripts/automation-mutation-ops.mjs";
import {
  fetchPrMetadataAndThreads,
  publishPrVerdict,
} from "../../scripts/automation-pr-review-ops.mjs";
import { resolveIncrementalReviewState } from "../../scripts/automation-pr-review-state.mjs";
import { fetchPrecheckContext } from "../../scripts/automation-precheck-fetch.mjs";
import {
  assessRedMainRecovery,
  closeClearedRedMainIssues,
  publishRedMainRevertPr,
  pushRedMainRevertBranch,
} from "../../scripts/automation-red-main-ops.mjs";
import {
  prepareSimplifyContext,
  publishSimplifyResult,
} from "../../scripts/automation-simplify-run.mjs";
import { collectTelemetryRuns } from "../../scripts/automation-telemetry-ops.mjs";
import {
  prepareTidyContext,
  publishTidyResult,
} from "../../scripts/automation-tidy-ops.mjs";
import {
  applyDeterministicDependabotFix,
  finalizeUnblockResolution,
  publishUnblockUpdate,
  rearmUnblockAutoMerge,
  replyToResolvedThreads,
  resolveAllowlistedThreads,
  snapshotUnblockAutoMerge,
  stageUnblockPublish,
  syncStaleBaseBranch,
} from "../../scripts/automation-unblock-ops.mjs";
import {
  fetchOrgPrTemplate,
  stageWorkContext,
} from "../../scripts/automation-work-ops.mjs";
import { fetchCandidateQueue } from "../../scripts/automation-work-queue.mjs";
import {
  applyWorkTriage,
  postWorkTriageComment,
  stageWorkTriageContext,
} from "../../scripts/automation-work-triage-ops.mjs";
import { selectPendingPartitions } from "../../scripts/partitioned-leg-ops.mjs";

export const OPERATIONS = Object.freeze({
  "admission:fetch-state": fetchAdmissionState,
  "architecture:fetch-open-issues": fetchOpenArchitectureIssues,
  "architecture:publish-proposals": publishArchitectureProposals,
  "dependabot:check-open-prs": checkOpenDependabotPrs,
  "investigation:compensate": compensateInvestigationTracker,
  "investigation:emit-events": emitInvestigationEvents,
  "investigation:post-comment": postInvestigationComment,
  "investigation:precheck-fetch": fetchPrecheckContext,
  "investigation:prune-branch": pruneInvestigationBranch,
  "investigation:stage-context": stageInvestigationContext,
  "investigation:stage-files": stageInvestigationFiles,
  "mutation:publish-report": publishMutationReport,
  "partitioned-stage:select-pending": selectPendingPartitions,
  "pr-review:fetch-metadata": fetchPrMetadataAndThreads,
  "pr-review:publish-verdict": publishPrVerdict,
  "pr-review:resolve-incremental-state": resolveIncrementalReviewState,
  "red-main:assess": assessRedMainRecovery,
  "red-main:close-cleared": closeClearedRedMainIssues,
  "red-main:publish-revert": publishRedMainRevertPr,
  "red-main:push-revert": pushRedMainRevertBranch,
  "simplify:prepare-context": prepareSimplifyContext,
  "simplify:publish-result": publishSimplifyResult,
  "telemetry:collect-runs": collectTelemetryRuns,
  "tidy:prepare-context": prepareTidyContext,
  "tidy:publish-result": publishTidyResult,
  "unblock:deterministic-fix": applyDeterministicDependabotFix,
  "unblock:finalize-resolution": finalizeUnblockResolution,
  "unblock:publish-update": publishUnblockUpdate,
  "unblock:rearm-automerge": rearmUnblockAutoMerge,
  "unblock:reply-threads": replyToResolvedThreads,
  "unblock:resolve-threads": resolveAllowlistedThreads,
  "unblock:snapshot-auto-merge": snapshotUnblockAutoMerge,
  "unblock:stage-publish": stageUnblockPublish,
  "unblock:sync-stale-base": syncStaleBaseBranch,
  "work-triage:apply": applyWorkTriage,
  "work-triage:post-comment": postWorkTriageComment,
  "work-triage:stage-context": stageWorkTriageContext,
  "work:fetch-org-pr-template": fetchOrgPrTemplate,
  "work:fetch-queue": fetchCandidateQueue,
  "work:precheck-fetch": fetchPrecheckContext,
  "work:stage-context": stageWorkContext,
});

export async function dispatchAutomationScript(operationId, runtime) {
  const key = typeof operationId === "string" ? operationId.trim() : "";
  if (!Object.hasOwn(OPERATIONS, key)) {
    throw new Error(`Unsupported automation github-script operation: ${key}`);
  }
  return await OPERATIONS[key](runtime);
}
