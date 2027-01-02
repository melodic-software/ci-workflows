import type { HarnessSettings } from "./config-types.ts";
import type {
  AuthMode,
  CheckSeverity,
  EffortLevel,
  HandoffReason,
  HarnessProblemCategory,
  RemediationKind,
  SecretProvider,
  StopReason,
  ToolProfile,
} from "./domain-values.ts";

export interface HarnessProblemV1 {
  readonly category: HarnessProblemCategory;
  readonly tool?: string | undefined;
  readonly subject?: string | undefined;
  readonly silentFailure?: boolean | undefined;
  readonly summary: string;
  readonly runId?: string | undefined;
  readonly stage?: string | undefined;
  readonly recordedAt?: string | undefined;
}

export type HarnessProblemEntry = string | HarnessProblemV1;

export type WorkItemId = string & { readonly __brand: "WorkItemId" };

export function asWorkItemId(raw: string | number): WorkItemId {
  const normalized = String(raw).trim();
  if (normalized === "") {
    throw new RangeError("WorkItemId must be a non-empty string");
  }
  return normalized as WorkItemId;
}

export interface WorkItemRef {
  readonly provider: string;
  readonly id: WorkItemId;
  readonly url: string;
  readonly title?: string | undefined;
}

export interface ChangeRef {
  readonly provider: string;
  readonly id: string;
  readonly url: string;
  readonly headSha: string;
}

export interface RunRef {
  readonly id: string;
  readonly url: string;
  readonly runner: string;
  readonly attempt: number;
}

export interface DeepLink {
  readonly label: string;
  readonly url: string;
}

export interface JudgeProvenance {
  readonly catalogSha: string;
  readonly resolvedModelId: string;
  readonly rubricHash: string;
}

export interface AgentCredential {
  readonly provider: SecretProvider;
  readonly authMode: AuthMode;
  readonly envVar: string;
  readonly secretName: string;
  readonly value: string;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface SandboxPolicy {
  readonly workspaceDir: string;
  readonly readOnlyPaths: readonly string[];
  readonly mode?: "bwrap" | "external" | undefined;
}

export interface DiscloseLimitsConfig {
  readonly maxTurns?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly startedAt?: string | undefined;
  readonly deadlineAt?: string | undefined;
  readonly notice?: string | undefined;
}

export interface AgentInvocation {
  readonly promptPath: string;
  readonly jsonSchemaPath?: string | undefined;
  readonly workingDir: string;
  readonly stage?: string | undefined;
  readonly model: string;
  readonly effort?: EffortLevel | undefined;
  readonly maxTurns: number;
  readonly harnessSettings?: HarnessSettings[keyof HarnessSettings] | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly allowedTools: readonly string[];
  readonly disallowedTools?: readonly string[] | undefined;
  readonly toolProfile?: ToolProfile | undefined;
  readonly permissionMode?: string | undefined;
  readonly sandbox: SandboxPolicy;
  readonly standardsDir?: string | undefined;
  readonly shellPath?: string | undefined;
  readonly traceparent: string;
  readonly credential: AgentCredential;
  readonly pluginDirs?: readonly string[] | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly blockOutsideReads?: boolean | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  readonly strictIsolation?: boolean | undefined;
}

export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly contextWindowTokens: number | null;
}

export interface AgentOutcome {
  readonly structuredOutputPath?: string | undefined;
  readonly structuredOutput?: unknown;
  readonly transcriptPath: string;
  readonly transcriptJsonPath?: string | undefined;
  readonly canonicalTranscriptPath?: string | undefined;
  readonly executionFilePath?: string | undefined;
  readonly executionFileClean?: boolean | undefined;
  readonly logFile?: string | undefined;
  readonly otelFile?: string | undefined;
  readonly runResultPath?: string | undefined;
  readonly sealedTranscriptPath?: string | undefined;
  readonly sealedOtelPath?: string | undefined;
  readonly patchPath?: string | undefined;
  readonly modelsUsed?: readonly string[] | undefined;
  readonly resetsAt?: string | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly costUsd?: number | null | undefined;
  readonly usage: AgentUsage;
  readonly turnsUsed: number;
  readonly stopReason?: StopReason | undefined;
  readonly handoffReason?: HandoffReason | undefined;
  readonly harnessProblems?: readonly HarnessProblemEntry[] | undefined;
  readonly discloseLimits?: DiscloseLimitsConfig | undefined;
}

export interface RawExecutionOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
  readonly outputCut?: "stdout" | "stderr" | undefined;
}

export interface ProcessExecutionOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinText: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly onStdoutLine?: ((line: string) => void) | undefined;
}

export type ProcessExecutor = (
  command: string,
  args: readonly string[],
  options: ProcessExecutionOptions,
) => Promise<RawExecutionOutput>;

export interface StageFinding {
  readonly severity: CheckSeverity;
  readonly message: string;
  readonly path?: string | undefined;
  readonly line?: number | undefined;
  readonly proofCommand?: string | undefined;
  readonly remediationKind?: RemediationKind | undefined;
}

export interface StageReport {
  readonly stageId: string;
  readonly status: "pass" | "fail" | "skip" | "hold";
  readonly summary: string;
  readonly metrics?: Readonly<Record<string, number | string | boolean>> | undefined;
  readonly findings?: readonly StageFinding[] | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
}
