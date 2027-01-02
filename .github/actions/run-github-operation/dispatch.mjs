const adHoc = () => import("../../scripts/automation-ad-hoc-ops.mjs");
const architecture = () => import("../../scripts/automation-architecture-ops.mjs");
const investigationFailure = () => import("../../scripts/automation-investigation-failure.mjs");
const investigation = () => import("../../scripts/automation-investigation-ops.mjs");
const prReview = () => import("../../scripts/automation-pr-review-ops.mjs");
const prReviewAssignment = () => import("../../scripts/automation-pr-review-assignment.mjs");
const prReviewApproval = () => import("../../scripts/find-approval-environment.mjs");
const prReviewApprovingReview = () => import("../../scripts/approving-review-request.mjs");
const prReviewOwnerRelease = () => import("../../scripts/collect-owner-release.mjs");
const prReviewState = () => import("../../scripts/automation-pr-review-state.mjs");
const precheck = () => import("../../scripts/automation-precheck-fetch.mjs");
const redMain = () => import("../../scripts/automation-red-main-ops.mjs");
const simplify = () => import("../../scripts/automation-simplify-run.mjs");
const telemetry = () => import("../../scripts/automation-telemetry-ops.mjs");
const tidy = () => import("../../scripts/automation-tidy-ops.mjs");
const unblock = () => import("../../scripts/automation-unblock-ops.mjs");
const unblockResolvePr = () => import("../../scripts/automation-unblock-resolve-pr.mjs");
const work = () => import("../../scripts/automation-work-ops.mjs");
const wipBranch = () => import("../../scripts/automation-wip-branch.mjs");
const workStart = () => import("../../scripts/automation-work-start.mjs");
const workQueue = () => import("../../scripts/automation-work-queue.mjs");
const workTriage = () => import("../../scripts/automation-work-triage-ops.mjs");
const partitionedLeg = () => import("../../scripts/partitioned-leg-ops.mjs");

export const OPERATIONS = Object.freeze({
  "ad-hoc:stage-named-issues": async (runtime) => (await adHoc()).stageNamedIssues(runtime),
  "architecture:fetch-open-issues": async (runtime) =>
    (await architecture()).fetchOpenArchitectureIssues(runtime),
  "architecture:publish-proposals": async (runtime) =>
    (await architecture()).publishArchitectureProposals(runtime),
  "investigation:compensate": async (runtime) =>
    (await investigationFailure()).compensateInvestigationTracker(runtime),
  "investigation:emit-events": async (runtime) =>
    (await investigation()).emitInvestigationEvents(runtime),
  "investigation:post-comment": async (runtime) =>
    (await investigation()).postInvestigationComment(runtime),
  "investigation:precheck-fetch": async (runtime) =>
    (await precheck()).fetchPrecheckContext(runtime),
  "investigation:stage-context": async (runtime) =>
    (await investigation()).stageInvestigationContext(runtime),
  "investigation:stage-files": async (runtime) =>
    (await investigation()).stageInvestigationFiles(runtime),
  "partitioned-stage:select-pending": async (runtime) =>
    (await partitionedLeg()).selectPendingPartitions(runtime),
  "pr-review:check-approving-review": async (runtime) =>
    (await prReviewApprovingReview()).checkApprovingReview(runtime),
  "pr-review:collect-owner-release": async (runtime) =>
    (await prReviewOwnerRelease()).collectOwnerReleaseEvidence(runtime),
  "pr-review:end-assignment": async (runtime) =>
    (await prReviewAssignment()).endAnsweredAssignment(runtime),
  "pr-review:fetch-metadata": async (runtime) => (await prReview()).fetchPrMetadata(runtime),
  "pr-review:find-approval-environment": async (runtime) =>
    (await prReviewApproval()).findApprovalEnvironment(runtime),
  "pr-review:publish-verdict": async (runtime) => (await prReview()).publishPrVerdict(runtime),
  "pr-review:request-approving-review": async (runtime) =>
    (await prReviewApprovingReview()).requestApprovingReview(runtime),
  "pr-review:resolve-incremental-state": async (runtime) =>
    (await prReviewState()).resolveIncrementalReviewState(runtime),
  "red-main:assess": async (runtime) => (await redMain()).assessRedMainRecovery(runtime),
  "red-main:close-cleared": async (runtime) => (await redMain()).closeClearedRedMainIssues(runtime),
  "red-main:publish-revert": async (runtime) => (await redMain()).publishRedMainRevertPr(runtime),
  "red-main:push-revert": async (runtime) => (await redMain()).pushRedMainRevertBranch(runtime),
  "simplify:prepare-context": async (runtime) => (await simplify()).prepareSimplifyContext(runtime),
  "simplify:publish-result": async (runtime) => (await simplify()).publishSimplifyResult(runtime),
  "telemetry:collect-runs": async (runtime) => (await telemetry()).collectTelemetryRuns(runtime),
  "tidy:prepare-context": async (runtime) => (await tidy()).prepareTidyContext(runtime),
  "tidy:publish-result": async (runtime) => (await tidy()).publishTidyResult(runtime),
  "unblock:deterministic-fix": async (runtime) =>
    (await unblock()).applyDeterministicDependabotFix(runtime),
  "unblock:finalize-resolution": async (runtime) =>
    (await unblock()).finalizeUnblockResolution(runtime),
  "unblock:publish-update": async (runtime) => (await unblock()).publishUnblockUpdate(runtime),
  "unblock:rearm-automerge": async (runtime) => (await unblock()).rearmUnblockAutoMerge(runtime),
  "unblock:reply-threads": async (runtime) => (await unblock()).replyToResolvedThreads(runtime),
  "unblock:resolve-pr-number": async (runtime) =>
    (await unblockResolvePr()).resolveUnblockPrNumber(runtime),
  "unblock:validate-gate": async (runtime) =>
    (await unblockResolvePr()).validateUnblockGate(runtime),
  "unblock:resolve-threads": async (runtime) =>
    (await unblock()).resolveAllowlistedThreads(runtime),
  "unblock:snapshot-auto-merge": async (runtime) =>
    (await unblock()).snapshotUnblockAutoMerge(runtime),
  "unblock:stage-publish": async (runtime) => (await unblock()).stageUnblockPublish(runtime),
  "unblock:sync-stale-base": async (runtime) => (await unblock()).syncStaleBaseBranch(runtime),
  "work-triage:apply": async (runtime) => (await workTriage()).applyWorkTriage(runtime),
  "work-triage:plan": async (runtime) => (await workTriage()).planWorkTriage(runtime),
  "work-triage:post-comment": async (runtime) =>
    (await workTriage()).postWorkTriageComment(runtime),
  "work-triage:stage-context": async (runtime) =>
    (await workTriage()).stageWorkTriageContext(runtime),
  "work:fetch-org-pr-template": async (runtime) => (await work()).fetchOrgPrTemplate(runtime),
  "work:fetch-queue": async (runtime) => (await workQueue()).fetchCandidateQueue(runtime),
  "work:precheck-fetch": async (runtime) => (await precheck()).fetchPrecheckContext(runtime),
  "work:resolve-wip-branch": async (runtime) =>
    (await wipBranch()).resolveVerifiedWipBranch(runtime),
  "work:return-cancelled-issue": async (runtime) =>
    (await workStart()).returnCancelledWorkIssue(runtime),
  "work:stage-context": async (runtime) => (await work()).stageWorkContext(runtime),
  "work:start-issue": async (runtime) => (await workStart()).startWorkIssue(runtime),
});

export async function dispatchAutomationScript(operationId, runtime) {
  const key = typeof operationId === "string" ? operationId.trim() : "";
  if (!Object.hasOwn(OPERATIONS, key)) {
    throw new Error(`Unsupported automation github-script operation: ${key}`);
  }
  return await OPERATIONS[key](runtime);
}
