import type { StageReport } from "../../shared/types.js";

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
