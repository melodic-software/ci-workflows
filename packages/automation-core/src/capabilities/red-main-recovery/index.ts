export { isFailedRunConclusion } from "#shared/code-hosting/index.ts";

export {
  attributeRedMainCulprit,
  buildFirstParentRange,
  classifyCommitStatus,
  confirmPersistentFailure,
  extractFailingCheckNames,
} from "./culprit-attribution.ts";
export {
  BREAK_GLASS_LABEL,
  DEFAULT_RED_MAIN_RECOVERY_CONFIG,
  decideRedMainRecovery,
  evaluateClearedDemotionIssues,
  extractRedMainRevertCulprit,
  formatRedMainRevertMarker,
  isRevertCommit,
  POST_MERGE_REVERTED_LABEL,
  planSignedRevert,
  resolveRedMainRecoveryConfig,
} from "./recovery-decision.ts";
export type * from "./types.ts";
