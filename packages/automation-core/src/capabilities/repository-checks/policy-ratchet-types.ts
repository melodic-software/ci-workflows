/**
 * Pure TypeScript type contracts for policy-ratchet scanners and evaluator.
 * Zero runtime code, zero Node builtins, zero I/O.
 */

import type {
  ExactContextBudget,
  RatchetMode,
  ResolvedAutomationConfig,
  StageReport,
} from "#shared/kernel/index.ts";

export interface BidiCodepointRule {
  readonly start: number;
  readonly end: number;
  readonly category: string;
}

export interface BidiScanEntry {
  readonly path: string;
  readonly content?: string;
  readonly bytes?: Uint8Array;
}

export interface BidiFinding {
  readonly rule: "bidi-unicode";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly codePoint: string;
  readonly category: string;
  readonly message: string;
}

export interface BidiScanOutcome {
  readonly findings: readonly BidiFinding[];
  readonly scannedCount: number;
  readonly skippedBinaryCount: number;
}

export type CantFailFindingKind =
  | "zero-assertion"
  | "recomputed-expectation"
  | "conditional-assertion"
  | "inert-assertion"
  | "mock-only-oracle"
  | "flaky-passes-suite"
  | "only-not-forbidden";

export type CantFailLanguage =
  "js-ts" | "python" | "csharp" | "go" | "bash" | "powershell" | "config";

export interface CantFailTestFinding {
  readonly rule: "cant-fail-test";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly name: string;
  readonly kind: CantFailFindingKind;
  readonly language: CantFailLanguage;
  readonly message: string;
}

export interface FileContentInput {
  readonly path: string;
  readonly content: string;
  readonly bytes?: Uint8Array;
}

export interface ContextBudgetFinding {
  readonly rule: "context-budget";
  readonly severity: "error";
  readonly file: string;
  readonly actualBytes: number;
  readonly maxBytes?: number;
  readonly actualLines?: number;
  readonly maxLines?: number;
  readonly message: string;
}

export interface InlineRunLinesFinding {
  readonly rule: "max-inline-run-lines";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface InlineScriptLinesFinding {
  readonly rule: "max-inline-script-lines";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface FunctionParamsFinding {
  readonly rule: "max-params";
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface DeepParentTraversalFinding {
  readonly rule: "no-deep-parent-traversal";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly message: string;
}

export interface SurvivingMutantEntry {
  readonly id?: string;
  readonly mutator?: string;
  readonly line?: number;
  readonly description?: string;
}

export interface MutationFileSummary {
  readonly path: string;
  readonly killed: number;
  readonly survived: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
  readonly survivingMutants?: readonly SurvivingMutantEntry[];
}

export interface MutationMutantRecord {
  readonly id?: string;
  readonly file: string;
  readonly line?: number;
  readonly mutator?: string;
  readonly status: string;
  readonly description?: string;
}

export interface MutationReportInput {
  readonly killed?: number;
  readonly survived?: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
  readonly files?: readonly MutationFileSummary[];
  readonly mutants?: readonly MutationMutantRecord[];
}

export interface DiffMutationFinding {
  readonly rule: "diff-surviving-mutants";
  readonly severity: "warning";
  readonly file: string;
  readonly line?: number;
  readonly survivedCount: number;
  readonly message: string;
}

export interface DiffMutationReport {
  readonly status: "skip" | "clean" | "reported";
  readonly detected: number;
  readonly survived: number;
  readonly total: number;
  readonly scopedFiles: readonly string[];
  readonly findings: readonly DiffMutationFinding[];
}

export interface WorkflowStructuralFinding {
  readonly rule:
    | "ban-env-scripts"
    | "max-if-operators"
    | "ban-if-fromjson"
    | "ban-if-format-packing"
    | "max-workflow-inputs"
    | "max-action-inputs"
    | "zero-workflow-comments"
    | "max-workflow-lines"
    | "require-job-timeout"
    | "require-sha-pins"
    | "ban-legacy-github-js";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly name?: string;
  readonly message: string;
}

export interface RatchetViolationFinding {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface PolicyRatchetConfigInput {
  readonly mode?: "auto" | "enforcing" | "advisory" | undefined;
  readonly maxInlineRunLines?: number;
  readonly maxInlineScriptLines?: number;
  readonly maxParams?: number;
  readonly bidiUnicode?: RatchetMode;
  readonly bidiUnicodeExclude?: readonly string[];
  readonly noDeepParentTraversal?: RatchetMode;
  readonly cantFailTests?: RatchetMode;
  readonly banEnvScripts?: RatchetMode;
  readonly maxIfOperators?: number;
  readonly banIfFormatPacking?: RatchetMode;
  readonly maxWorkflowInputs?: number;
  readonly maxWorkflowInputsByFile?: Readonly<Record<string, number>>;
  readonly maxActionInputs?: number;
  readonly zeroWorkflowComments?: RatchetMode;
  readonly maxWorkflowLines?: number;
  readonly requireJobTimeout?: RatchetMode;
  readonly requireShaPins?: RatchetMode;
  readonly requireShaPinsStrict?: boolean;
  readonly banLegacyGithubJs?: RatchetMode;
  readonly contextBudgetsKb?: Readonly<Record<string, number>>;
  readonly contextBudgets?: Readonly<Record<string, ExactContextBudget>>;
}

export interface ResolvedPolicyRatchetSettings {
  readonly mode?: "auto" | "enforcing" | "advisory" | undefined;
  readonly maxInlineRunLines: number;
  readonly maxInlineScriptLines: number;
  readonly maxParams: number;
  readonly bidiUnicode: RatchetMode;
  readonly bidiUnicodeExclude: readonly string[];
  readonly noDeepParentTraversal: RatchetMode;
  readonly cantFailTests: RatchetMode;
  readonly banEnvScripts: RatchetMode;
  readonly maxIfOperators: number;
  readonly banIfFormatPacking: RatchetMode;
  readonly maxWorkflowInputs: number;
  readonly maxWorkflowInputsByFile: Readonly<Record<string, number>>;
  readonly maxActionInputs: number;
  readonly zeroWorkflowComments: RatchetMode;
  readonly maxWorkflowLines: number;
  readonly requireJobTimeout: RatchetMode;
  readonly requireShaPins: RatchetMode;
  readonly requireShaPinsStrict: boolean;
  readonly banLegacyGithubJs: RatchetMode;
  readonly contextBudgetsKb: Readonly<Record<string, number>>;
  readonly contextBudgets: Readonly<Record<string, ExactContextBudget>>;
}

export type PolicyRatchetOverrides =
  | Partial<ResolvedAutomationConfig["checks"]["ratchets"]>
  | PolicyRatchetConfigInput;

export interface EvaluatePolicyRatchetsInput {
  readonly files: readonly FileContentInput[];
  readonly bidiFiles?: readonly FileContentInput[];
  readonly baseFiles?: readonly FileContentInput[];
  readonly changedFiles?: readonly string[];
  readonly gitBinaryPaths?: ReadonlySet<string>;
  readonly mutationReport?: MutationReportInput | null;
  readonly ratchets?: PolicyRatchetOverrides;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly configPath?: string;
}

export interface PolicyRatchetsCoreResult {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly blockingFindings: readonly RatchetViolationFinding[];
  readonly advisoryFindings: readonly (RatchetViolationFinding & {
    readonly severity: "warning";
  })[];
  readonly mutationReport: DiffMutationReport;
}

export interface PolicyRatchetsResult extends PolicyRatchetsCoreResult {
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}
