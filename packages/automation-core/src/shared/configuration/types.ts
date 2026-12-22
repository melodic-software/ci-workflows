import type {
  ArchitectureScanningConfig,
  AuthMode,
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
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
  StageExecutionConfig,
  StageIncrementalConfig,
  StagePolicyEntry,
  StageProfileConfig,
  WorkType,
} from "#shared/kernel/index.ts";

export type {
  ArchitectureScanningConfig,
  AuthMode,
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
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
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
