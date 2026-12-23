/**
 * Type contracts for the policy-ratchet findings the standards engine returns.
 */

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

export interface RatchetViolationFinding {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}
