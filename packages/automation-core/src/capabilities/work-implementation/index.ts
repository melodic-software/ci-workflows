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
export { renderWorkImplementationComment } from "./work-context.ts";
