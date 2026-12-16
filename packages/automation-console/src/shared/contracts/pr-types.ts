/**
 * Pure pull-request pipeline IR, soundness-verdict types, and boundary parse error.
 * Zero Node builtins, zero I/O, 100% erasable TypeScript.
 */

export type CheckKind = "check" | "code-review-gate";
export type CheckState =
  | "SUCCESS"
  | "SKIPPED"
  | "NEUTRAL"
  | "PENDING"
  | "FAILURE";

export interface CheckRunIR {
  readonly name: string;
  readonly kind: CheckKind;
  readonly state: CheckState;
  readonly url?: string | undefined;
}

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
export type ReviewDecision =
  | "APPROVED"
  | "REVIEW_REQUIRED"
  | "CHANGES_REQUESTED"
  | null;

export interface ReviewThreadIR {
  readonly id: string;
  readonly resolved: boolean;
  readonly outdated: boolean;
  readonly path?: string | undefined;
}

export interface PrSnapshotIR {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly mergeable: MergeableState;
  readonly reviewDecision: ReviewDecision;
  readonly checks: readonly CheckRunIR[];
  readonly unresolvedThreads: readonly ReviewThreadIR[];
  readonly hadPreviousPassingCi: boolean;
  readonly ownerGatePending: boolean;
}

export interface CiClean {
  readonly status: "clean";
  readonly checks: readonly (CheckRunIR & {
    readonly state: "SUCCESS" | "SKIPPED" | "NEUTRAL";
  })[];
}

export interface ReadyPrProof {
  readonly mergeability: "clear";
  readonly threads: readonly [];
  readonly ci: CiClean;
  readonly gate: {
    readonly state: "OPEN";
    readonly isDraft: false;
    readonly ownerGatePending: false;
    readonly reviewDecision: Exclude<
      ReviewDecision,
      "CHANGES_REQUESTED" | "REVIEW_REQUIRED"
    >;
  };
}

export interface ReadyPr {
  readonly status: "READY";
  readonly exitCode: 0;
  readonly number: number;
  readonly headSha: string;
  readonly proof: ReadyPrProof;
}

export type BlockerTier = "conflicts" | "threads" | "ci" | "merge-gate";

export interface BlockedPr {
  readonly status: "BLOCKED";
  readonly exitCode: 2 | 3 | 4 | 5;
  readonly number: number;
  readonly headSha: string;
  readonly tier: BlockerTier;
  readonly reasons: readonly string[];
  readonly hadPreviousPassingCi: boolean;
}

export interface WaitingPr {
  readonly status: "WAITING";
  readonly exitCode: 6;
  readonly number: number;
  readonly headSha: string;
  readonly pendingChecks: readonly string[];
  readonly ownerGatePending: boolean;
}

export type PrVerdict = ReadyPr | BlockedPr | WaitingPr;

export interface StackFrontierVerdict {
  readonly frontierPr: number | null;
  readonly verdicts: readonly PrVerdict[];
}

export class BoundaryParseError extends Error {
  readonly boundary: string;
  readonly field: string;

  constructor(boundaryOrMessage: string, field?: string, message?: string) {
    const resolvedBoundary = field !== undefined ? boundaryOrMessage : "input";
    const resolvedField = field ?? "payload";
    const resolvedMessage = message ?? boundaryOrMessage;
    super(
      `boundary parse failure [${resolvedBoundary}:${resolvedField}]: ${resolvedMessage}`,
    );
    this.name = "BoundaryParseError";
    this.boundary = resolvedBoundary;
    this.field = resolvedField;
  }
}
