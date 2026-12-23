import type {
  ArchitectureScanningConfig,
  AuthMode,
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  CapabilityTier,
  CodeqlChecksConfig,
  CodeqlLanguage,
  EffortLevel,
  HarnessId,
  IncrementalFollowUpMode,
  McpServerConfig,
  MutationPartitionRule,
  MutationTestingConfig,
  PipelineExecutionMode,
  PolicyCascadeConfig,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
  SemanticClassifierConfig,
  SemanticClassifierMode,
  StageExecutionConfig,
  StageIncrementalConfig,
  StagePolicyEntry,
  StageProfileConfig,
  WorkType,
} from "#shared/kernel/index.ts";

export type {
  ArchitectureScanningConfig,
  AuthMode,
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  CapabilityTier,
  CodeqlChecksConfig,
  CodeqlLanguage,
  EffortLevel,
  HarnessId,
  IncrementalFollowUpMode,
  McpServerConfig,
  MutationPartitionRule,
  MutationTestingConfig,
  PipelineExecutionMode,
  PolicyCascadeConfig,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
  SemanticClassifierConfig,
  SemanticClassifierMode,
  StageExecutionConfig,
  StageIncrementalConfig,
  StagePolicyEntry,
  StageProfileConfig,
  WorkType,
};

export interface Rejection {
  readonly path: string;
  readonly message: string;
  readonly code: string;
}

export interface ConfigWarning {
  readonly path: string;
  readonly message: string;
  readonly code: string;
}
