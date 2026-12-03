export * from "./config-resolver/index.js";
export type * from "./types.js";

import type {
  AgentAdapter,
  AgentInvocation,
  AgentUsage,
  CheckRunIR,
  CheckState,
  FailureClass,
  FailureDetail,
  PrSnapshotIR,
  PrVerdict,
  Result,
  ReviewDecision,
  ReviewThreadIR,
  StackFrontierVerdict,
  StageContext,
  StageHandler,
  StageMiddleware,
  StageReport,
} from "./types.js";

export declare const FAILURE_CLASSES: ReadonlySet<FailureClass>;
export declare function ok<T>(value: T): {
  readonly ok: true;
  readonly value: T;
};
export declare function err(detail: {
  readonly code: FailureClass;
  readonly message: string;
  readonly retryable?: boolean;
}): { readonly ok: false; readonly error: FailureDetail };

export declare function createCheckRunIR(check: CheckRunIR): CheckRunIR;
export declare function createReviewThreadIR(
  thread: ReviewThreadIR,
): ReviewThreadIR;
export declare function createPrSnapshotIR(
  snapshot: PrSnapshotIR,
): PrSnapshotIR;

export declare const OWNER_GATE_NAMES: ReadonlySet<string>;
export declare class BoundaryParseError extends Error {
  constructor(message: string);
}
export declare function normalizeCheckState(
  rawStatus: unknown,
  rawConclusion: unknown,
): CheckState;
export declare function parseReviewDecision(raw: unknown): ReviewDecision;
export declare function parseGitHubPrSnapshot(raw: unknown): PrSnapshotIR;

export declare function evaluatePrReadiness(pr: PrSnapshotIR): PrVerdict;
export declare function evaluateStackFrontier(
  stack: readonly PrSnapshotIR[],
): StackFrontierVerdict;

export declare class SoundnessViolationError extends Error {
  readonly invariant: string;
  readonly exitCode: number;
  constructor(invariant: string, message: string);
}
export declare function assertSoundPrVerdict(
  snapshot: PrSnapshotIR,
  verdict: PrVerdict,
): PrVerdict;
export declare function assertSoundStageReport(
  report: StageReport,
  options?: { readonly requireRunProvenErrors?: boolean },
): StageReport;

export declare function runPipeline(params: {
  readonly handler: StageHandler;
  readonly middlewares?: readonly StageMiddleware[];
  readonly ctx: StageContext;
  readonly requireRunProvenErrors?: boolean;
}): Promise<Result<StageReport>>;

export declare function renderStageStepSummary(report: StageReport): string;
export declare function renderFrontierStepSummary(
  stack: StackFrontierVerdict,
): string;
export declare function writeStepSummary(
  markdown: string,
  summaryPath?: string,
): boolean;

export declare function formatVerdictNdjson(observation: {
  readonly sequence: number;
  readonly observedAt: string;
  readonly verdict: PrVerdict;
}): string;
export declare function renderFrontierOutput(params: {
  readonly stack: StackFrontierVerdict;
  readonly observedAt: string;
  readonly pretty?: boolean;
  readonly startSequence?: number;
}): string;

export declare function buildTraceContext(input: {
  readonly runId: string | number;
  readonly runAttempt: string | number;
  readonly job: string;
  readonly lane: string;
  readonly credentialSecretName: string;
}): {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
};
export declare function buildOtlpSpanRecord(span: {
  readonly traceId: string;
  readonly spanId: string;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: "ok" | "error";
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}): Record<string, unknown>;

export declare class SecurityGuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}
export declare function protectGitMounts(
  workspaceDir: string,
): readonly string[];
export declare function collectReadOnlyMounts(
  policy: import("./types.js").SandboxPolicy,
): readonly string[];
export declare function buildSandboxCommand(
  policy: import("./types.js").SandboxPolicy,
  command: string,
  args: readonly string[],
  options?: {
    readonly hasBwrap?: () => boolean;
    readonly bwrapBinary?: string;
  },
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly readOnlyMounts: readonly string[];
};
export declare function assertSafeSyncOutPath(
  rootDir: string,
  relativePath: string,
): string;
export declare function assertNoOwnedConfigKeys(
  candidate: Record<string, unknown>,
  ownedKeys?: readonly string[],
): void;
export declare function scrubCredentials(
  text: string,
  secretValues?: readonly string[],
): string;

export declare function classifyStreamError(
  message: string,
  status?: number,
): {
  readonly code: FailureClass;
  readonly retryable: boolean;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
};
export declare function parseAgentStream(ndjsonText: string): {
  readonly usage: AgentUsage;
  readonly turnsUsed: number;
  readonly streamError: {
    readonly message: string;
    readonly status?: number;
    readonly code: FailureClass;
    readonly retryable: boolean;
    readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
  } | null;
  readonly structuredOutput: unknown;
};

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdinText: string;
  },
) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

export declare const SUPPORTED_PROVIDERS: readonly ["claude", "custom-command"];
export declare function buildClaudeArgs(
  request: AgentInvocation,
): readonly string[];
export declare function createClaudeAdapter(options?: {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function createCustomCommandAdapter(options: {
  readonly command: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function resolveAgentAdapter(spec: {
  readonly providerId: "claude" | "custom-command";
  readonly binary?: string;
  readonly command?: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
