import type {
  ArchitectureScanningConfig,
  AuthMode,
  CapabilityGrantPolicy,
  CapabilityTier,
  EffortLevel,
  HarnessId,
  McpServerConfig,
  MutationPartitionRule,
  MutationTestingConfig,
  PipelineExecutionMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
  StageExecutionConfig,
  StagePolicyEntry,
  StageProfileConfig,
  WorkType,
} from "#shared/kernel/index.ts";

export type {
  ArchitectureScanningConfig,
  AuthMode,
  CapabilityGrantPolicy,
  CapabilityTier,
  EffortLevel,
  HarnessId,
  McpServerConfig,
  MutationPartitionRule,
  MutationTestingConfig,
  PipelineExecutionMode,
  ProviderId,
  RatchetMode,
  ResolvedAutomationConfig,
  SecretProvider,
  StageExecutionConfig,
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
