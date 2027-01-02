import type {
  ArchitectureScanningConfig,
  AuthMode,
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  ClaudeCodeEnvironment,
  ClaudeCodeSettings,
  CommentPolicyConventionsConfig,
  CommentPolicyDocScope,
  CommentPolicyLintMode,
  CommentPolicyPosture,
  ConventionsConfig,
  EffortLevel,
  GardeningConfig,
  HarnessId,
  HarnessSettings,
  IncrementalFollowUpMode,
  McpServerConfig,
  ModelLevel,
  PipelineExecutionMode,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  ProviderId,
  ResolvedAutomationConfig,
  ReviewPolicy,
  SecretProvider,
  SemanticClassifierConfig,
  SemanticClassifierMode,
  SetupConfig,
  SourceControlConventionsConfig,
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
  ClaudeCodeEnvironment,
  ClaudeCodeSettings,
  CommentPolicyConventionsConfig,
  CommentPolicyDocScope,
  CommentPolicyLintMode,
  CommentPolicyPosture,
  ConventionsConfig,
  EffortLevel,
  GardeningConfig,
  HarnessId,
  HarnessSettings,
  IncrementalFollowUpMode,
  McpServerConfig,
  ModelLevel,
  PipelineExecutionMode,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  ProviderId,
  ResolvedAutomationConfig,
  ReviewPolicy,
  SecretProvider,
  SemanticClassifierConfig,
  SemanticClassifierMode,
  SetupConfig,
  SourceControlConventionsConfig,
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
