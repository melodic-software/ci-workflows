declare module "*/standards/components/policy-ratchets/lib/code-scanners.mjs" {
  export const BIDI_UNICODE_REGEX: RegExp;
  export const BINARY_EXTENSIONS: ReadonlySet<string>;
  export const CODEPOINT_RULES: readonly import("./policy-ratchet-types.ts").BidiCodepointRule[];
  export const DEFAULT_RATCHETS: import("./policy-ratchet-types.ts").ResolvedPolicyRatchetSettings;
  export const TEXT_BASENAMES: ReadonlySet<string>;
  export const TEXT_EXTENSIONS: ReadonlySet<string>;

  export function classifyCodePoint(codePoint: number): string | null;
  export function decodeBidiCandidateBytes(bytes: Uint8Array): string;
  export function formatCodePoint(codePoint: number): string;
  export function hasUtf16Bom(bytes: Uint8Array): boolean;
  export function isBinaryPath(filePath: string): boolean;
  export function isKnownTextPath(filePath: string): boolean;
  export function isValidUtf8(bytes: Uint8Array): boolean;
  export function maskJsLiterals(line: string): string;

  export function scanTextForBidiUnicode(
    text: string,
    filePath: string,
    severity?: "error" | "warning",
  ): readonly import("./policy-ratchet-types.ts").BidiFinding[];

  export function scanBytesForBidiUnicode(
    bytes: Uint8Array,
    filePath: string,
    severity?: "error" | "warning",
    gitBinaryPaths?: ReadonlySet<string>,
  ): {
    readonly skipped: boolean;
    readonly findings: readonly import("./policy-ratchet-types.ts").BidiFinding[];
  };

  export function scanRepositoryEntriesForBidiUnicode(
    entries: readonly import("./policy-ratchet-types.ts").BidiScanEntry[],
    mode?: "off" | "warn" | "error",
    gitBinaryPaths?: ReadonlySet<string>,
    excludePaths?: readonly string[],
  ): import("./policy-ratchet-types.ts").BidiScanOutcome;

  export function evaluateBidiUnicode(
    files: readonly import("./policy-ratchet-types.ts").BidiScanEntry[],
    mode?: "off" | "warn" | "error",
    gitBinaryPaths?: ReadonlySet<string>,
    excludePaths?: readonly string[],
  ): readonly import("./policy-ratchet-types.ts").BidiFinding[];

  export function evaluateCantFailTests(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").CantFailTestFinding[];

  export function evaluateContextBudgets(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    budgetsKb?: Readonly<Record<string, number>>,
    contextBudgets?: Readonly<
      Record<string, import("#shared/kernel/index.ts").ExactContextBudget>
    >,
  ): readonly import("./policy-ratchet-types.ts").ContextBudgetFinding[];

  export function evaluateFunctionParams(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxParams?: number,
  ): readonly import("./policy-ratchet-types.ts").FunctionParamsFinding[];

  export function evaluateDeepParentTraversals(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").DeepParentTraversalFinding[];

  export function evaluateDiffMutationReport(params?: {
    readonly mutationReport?:
      | import("./policy-ratchet-types.ts").MutationReportInput
      | null;
    readonly changedFiles?: readonly string[];
  }): import("./policy-ratchet-types.ts").DiffMutationReport;

  export function evaluateInlineRunLines(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxInlineRunLines?: number,
  ): readonly import("./policy-ratchet-types.ts").InlineRunLinesFinding[];

  export function evaluateInlineScriptLines(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxInlineScriptLines?: number,
  ): readonly import("./policy-ratchet-types.ts").InlineScriptLinesFinding[];
}

declare module "*/standards/components/policy-ratchets/lib/workflow-scanners.mjs" {
  export function evaluateInlineRunLines(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxInlineRunLines?: number,
  ): readonly import("./policy-ratchet-types.ts").InlineRunLinesFinding[];

  export function evaluateInlineScriptLines(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxInlineScriptLines?: number,
  ): readonly import("./policy-ratchet-types.ts").InlineScriptLinesFinding[];

  export function evaluateEnvScripts(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateWorkflowIfComplexity(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxIfOperators?: number,
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateIfFormatPacking(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateWorkflowAndActionInputs(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxWorkflowInputs?: number,
    maxActionInputs?: number,
    maxWorkflowInputsByFile?: Readonly<Record<string, number>>,
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateWorkflowComments(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateWorkflowLineCount(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    maxWorkflowLines?: number,
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateJobTimeouts(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateActionShaPins(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
    options?: { readonly strict?: boolean },
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];

  export function evaluateLegacyGithubJs(
    files: readonly import("./policy-ratchet-types.ts").FileContentInput[],
    mode?: "off" | "warn" | "error",
  ): readonly import("./policy-ratchet-types.ts").WorkflowStructuralFinding[];
}

declare module "*/standards/components/policy-ratchets/lib/evaluator.mjs" {
  export const DEFAULT_RATCHETS: import("./policy-ratchet-types.ts").ResolvedPolicyRatchetSettings;

  export function resolvePolicyRatchetSettings(
    overrides?: import("./policy-ratchet-types.ts").PolicyRatchetOverrides,
  ): import("./policy-ratchet-types.ts").ResolvedPolicyRatchetSettings;

  export function evaluatePolicyRatchets(
    input: import("./policy-ratchet-types.ts").EvaluatePolicyRatchetsInput,
  ): import("./policy-ratchet-types.ts").PolicyRatchetsCoreResult;
}
