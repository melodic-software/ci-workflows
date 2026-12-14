export {
  type ArchitectureBoundaryViolation,
  type ArchitectureScanInput,
  type ArchitectureScanResult,
  evaluateArchitectureBoundaries,
  type ModuleImportEdge,
  type ModuleSizeEntry,
} from "./boundary-scanner.ts";
export {
  type ArchitectureProposalCandidate,
  type ArchitectureProposalCategory,
  buildSealedDisclosuresPayload,
  dropSecurityDisclosures,
  normalizeArchitectureScanOutput,
  type SealedDisclosuresEnvelopePayload,
  type SecurityDisclosureFilterInput,
  type SecurityDisclosureFilterResult,
  type SecurityDisclosureRecord,
} from "./disclosure-filter.ts";
export {
  type ArchitectureProposalPlan,
  type ArchitectureSummaryCardInput,
  computeProposalFingerprint,
  type ExistingArchitectureIssue,
  normalizeProposalTitleKey,
  type PlanArchitectureProposalsInput,
  type PlannedArchitectureProposal,
  planArchitectureProposals,
  renderArchitectureProposalIssue,
  renderArchitectureSummaryCard,
} from "./proposal-planner.ts";
export {
  extractTelemetryHotspots,
  type TelemetryHotspot,
  type TelemetryHotspotSummary,
} from "./telemetry-hotspots.ts";
