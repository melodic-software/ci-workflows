import type { ResolvedFactoryConfig, StageReport } from "../../shared/types.js";

export declare const DEFAULT_PARALLEL_CHECK_IDS: readonly string[];
export declare function evaluateChecksOutcome(params: {
  readonly configPath?: string;
  readonly outcomes: Readonly<Record<string, string | undefined>>;
}): {
  readonly outcome: "success" | "failure";
  readonly failedChecks: readonly string[];
  readonly report: StageReport;
  readonly summaryMarkdown: string;
};

export declare const BIDI_UNICODE_REGEX: RegExp;
export declare function evaluateBidiUnicode(
  files: readonly { readonly path: string; readonly content: string }[],
  mode?: "off" | "warn" | "error",
): readonly {
  readonly rule: "bidi-unicode";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly message: string;
}[];
export declare function evaluateContextBudgets(
  files: readonly { readonly path: string; readonly content: string }[],
  budgetsKb?: Readonly<Record<string, number>>,
): readonly {
  readonly rule: "context-budget";
  readonly severity: "error";
  readonly file: string;
  readonly actualBytes: number;
  readonly maxBytes: number;
  readonly message: string;
}[];
export declare function evaluateInlineRunLines(
  files: readonly { readonly path: string; readonly content: string }[],
  maxInlineRunLines?: number,
): readonly {
  readonly rule: "max-inline-run-lines";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}[];
export declare function evaluateFunctionParams(
  files: readonly { readonly path: string; readonly content: string }[],
  maxParams?: number,
): readonly {
  readonly rule: "max-params";
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}[];
export declare function evaluateFactoryRatchets(input: {
  readonly files: readonly {
    readonly path: string;
    readonly content: string;
  }[];
  readonly baseFiles?: readonly {
    readonly path: string;
    readonly content: string;
  }[];
  readonly ratchets?: Partial<ResolvedFactoryConfig["checks"]["ratchets"]>;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly configPath?: string;
}): {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly blockingFindings: readonly {
    readonly rule: string;
    readonly severity: "error" | "warning";
    readonly file: string;
    readonly line?: number;
    readonly message: string;
  }[];
  readonly advisoryFindings: readonly {
    readonly rule: string;
    readonly severity: "warning";
    readonly file: string;
    readonly line?: number;
    readonly message: string;
  }[];
  readonly report: StageReport;
  readonly summaryMarkdown: string;
};
