import type { PrRisk } from "#shared/presentation/index.ts";

import type { AdHocCapability, AdHocMode } from "./ad-hoc-context.ts";

export interface AdHocFinding {
  readonly severity: "high" | "medium" | "low" | "info";
  readonly path?: string | undefined;
  readonly title: string;
  readonly detail: string;
}

export interface AdHocCheck {
  readonly command: string;
  readonly result: "passed" | "failed" | "not-run";
  readonly detail: string;
}

export interface PerfBenchmarkMetrics {
  readonly command: string;
  readonly samples: number;
  readonly baseline_median_ms: number;
  readonly candidate_median_ms: number;
  readonly baseline_p95_ms?: number | undefined;
  readonly candidate_p95_ms?: number | undefined;
  readonly improvement_pct: number;
  readonly sigma_separation: number;
}

export interface AdHocStructuredOutput {
  readonly status: "changes-proposed" | "clean" | "findings-reported" | "skipped";
  readonly capability: AdHocCapability;
  readonly mode: AdHocMode;
  readonly summary: string;
  readonly changes: readonly string[];
  readonly findings: readonly AdHocFinding[];
  readonly files_changed: readonly string[];
  readonly checks: readonly AdHocCheck[];
  readonly remaining_work: readonly string[];
  readonly risk: PrRisk | null | undefined;
  readonly benchmark?: PerfBenchmarkMetrics | undefined;
  readonly harness_problems: readonly string[];
}

export interface BenchmarkGateEvaluation {
  readonly required: boolean;
  readonly passed: boolean;
  readonly computedImprovementPct: number | null;
  readonly reason: string;
}

export function allChecksPassed(output: AdHocStructuredOutput): boolean {
  return output.checks.length > 0 && output.checks.every(({ result }) => result === "passed");
}
