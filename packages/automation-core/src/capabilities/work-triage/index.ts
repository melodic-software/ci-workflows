export { computeWorkItemBodySha256 } from "#shared/work-tracking/index.ts";

export {
  type ActionRequiredItem,
  isActionRequiredComment,
  renderActionRequiredComment,
} from "./action-required.ts";
export {
  evaluateWorkTriageAdmission,
  preclassifyWorkTriage,
  type TriageWorkType,
  type WorkTriageAdmissionDecision,
  type WorkTriagePreclassification,
} from "./triage-admission.ts";
export {
  evaluateWorkTriageDeduplication,
  type OpenWorkPullRequestRef,
  type WorkTriageDeduplicationInput,
  type WorkTriageDeduplicationResult,
} from "./triage-dedup.ts";
export {
  buildTriageInvestigationHandoffPayload,
  evaluateTriageInvestigationChain,
  resolveTriageInvestigationHandoff,
  type TriageInvestigationChainDecision,
  type TriageInvestigationChainInput,
  type TriageInvestigationHandoffPayload,
  type TriageNextAction,
} from "./triage-handoff.ts";
