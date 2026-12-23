/**
 * Pure TypeScript policy-ratchet configuration IR contracts.
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

export type RatchetMode = "off" | "warn" | "error";
export type StaticAnalysisMode = "auto" | "enforcing" | "advisory";

export interface ExactContextBudget {
  readonly maxBytes?: number | undefined;
  readonly maxLines?: number | undefined;
}

export interface ChecksRatchetsConfig {
  readonly mode?: StaticAnalysisMode | undefined;
  readonly maxInlineRunLines: number;
  readonly maxInlineScriptLines: number;
  readonly maxParams: number;
  readonly bidiUnicode: RatchetMode;
  readonly bidiUnicodeExclude: readonly string[];
  readonly noDeepParentTraversal: RatchetMode;
  readonly cantFailTests: RatchetMode;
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
  readonly noSuppressionGrowth?: RatchetMode;
  readonly contextBudgetsKb: Readonly<Record<string, number>>;
  readonly contextBudgets?: Readonly<Record<string, ExactContextBudget>>;
}
