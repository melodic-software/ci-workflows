export {
  type ActiveWipWorkEntry,
  type AllocatedWipSlot,
  type AllocateWipSlotsResult,
  allocateWipSlots,
  claimNextSlotId,
  classifyOpenPullRequestsForWip,
  getWipCandidateSkipReason,
  type OpenWorkPullRequestInfo,
  type WipCandidateWorkItem,
  type WipClassificationResult,
  type WipSlotClaimResult,
} from "./slot-allocator.ts";
export {
  buildWorkContextBundle,
  parseLatestWorkFailureMarker,
  renderWorkImplementationComment,
  type WorkContextBundle,
  type WorkFailureMarkerInfo,
} from "./work-context.ts";
