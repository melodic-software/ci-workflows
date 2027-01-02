export {
  computeWorkItemBodySha256,
  findTrustedTriageComment,
} from "#shared/work-tracking/index.ts";

export {
  evaluateWorkTriageAdmission,
  preclassifyWorkTriage,
  type TriageWorkType,
  type WorkTriageAdmissionDecision,
  type WorkTriagePreclassification,
} from "./triage-admission.ts";
export {
  renderTriageComment,
  type TriageCommentInput,
  type TriageNextAction,
} from "./triage-comment.ts";
export {
  evaluateWorkTriageDeduplication,
  type OpenWorkPullRequestRef,
  type WorkTriageDeduplicationInput,
  type WorkTriageDeduplicationResult,
} from "./triage-dedup.ts";
