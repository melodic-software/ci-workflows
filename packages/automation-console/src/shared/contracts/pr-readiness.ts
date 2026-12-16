/**
 * Pure PR snapshot parser and proof-carrying PR readiness / stack-frontier evaluator.
 * Blocker precedence follows tier-major order: conflicts -> threads -> ci -> merge-gate.
 * Zero Node builtins, zero I/O.
 */

import {
  BoundaryParseError,
  type CheckRunIR,
  type CiClean,
  type PrSnapshotIR,
  type PrVerdict,
  type ReadyPr,
  type ReviewThreadIR,
  type StackFrontierVerdict,
} from "./pr-types.ts";

const CLEAN_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
const TIER_EXIT_CODE: Readonly<
  Record<"conflicts" | "threads" | "ci" | "merge-gate", 2 | 3 | 4 | 5>
> = Object.freeze({
  conflicts: 2,
  threads: 3,
  ci: 4,
  "merge-gate": 5,
});

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCheckState(rawState: unknown): CheckRunIR["state"] {
  const upper =
    typeof rawState === "string" ? rawState.trim().toUpperCase() : "";
  switch (upper) {
    case "SUCCESS":
    case "COMPLETED":
      return "SUCCESS";
    case "SKIPPED":
      return "SKIPPED";
    case "NEUTRAL":
      return "NEUTRAL";
    case "PENDING":
    case "QUEUED":
    case "IN_PROGRESS":
    case "EXPECTED":
      return "PENDING";
    default:
      return "FAILURE";
  }
}

function parseChecks(rawChecks: unknown): readonly CheckRunIR[] {
  if (!Array.isArray(rawChecks)) return [];
  const result: CheckRunIR[] = [];
  for (const item of rawChecks) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const kind: CheckRunIR["kind"] =
      item.kind === "code-review-gate" ? "code-review-gate" : "check";
    const state = normalizeCheckState(
      item.state ?? item.conclusion ?? item.status,
    );
    const url = typeof item.url === "string" ? item.url : undefined;
    result.push({
      name: item.name,
      kind,
      state,
      ...(url === undefined ? {} : { url }),
    });
  }
  return result;
}

function parseReviewThreads(rawThreads: unknown): readonly ReviewThreadIR[] {
  if (!Array.isArray(rawThreads)) return [];
  const result: ReviewThreadIR[] = [];
  for (const item of rawThreads) {
    if (!isRecord(item) || item.id === undefined) continue;
    const resolved = Boolean(item.resolved ?? item.isResolved);
    const outdated = Boolean(item.outdated ?? item.isOutdated);
    const path = typeof item.path === "string" ? item.path : undefined;
    if (!resolved) {
      result.push({
        id: String(item.id),
        resolved,
        outdated,
        ...(path === undefined ? {} : { path }),
      });
    }
  }
  return result;
}

function normalizePrState(rawState: unknown): PrSnapshotIR["state"] {
  const upper = typeof rawState === "string" ? rawState.toUpperCase() : "OPEN";
  return upper === "CLOSED" || upper === "MERGED" ? upper : "OPEN";
}

function normalizeMergeable(rawMergeable: unknown): PrSnapshotIR["mergeable"] {
  const upper =
    typeof rawMergeable === "string" ? rawMergeable.toUpperCase() : "UNKNOWN";
  return upper === "MERGEABLE" || upper === "CONFLICTING" ? upper : "UNKNOWN";
}

function normalizeReviewDecision(
  rawDecision: unknown,
): PrSnapshotIR["reviewDecision"] {
  const upper =
    typeof rawDecision === "string" ? rawDecision.toUpperCase() : null;
  if (
    upper === "APPROVED" ||
    upper === "REVIEW_REQUIRED" ||
    upper === "CHANGES_REQUESTED"
  ) {
    return upper;
  }
  return null;
}

/**
 * Parse a raw GitHub PR payload at the hosting boundary into a strictly typed
 * `PrSnapshotIR`, raising `BoundaryParseError` on missing identifiers.
 */
export function parseGitHubPrSnapshot(raw: unknown): PrSnapshotIR {
  if (!isRecord(raw)) {
    throw new BoundaryParseError("Pull request payload must be an object");
  }
  const number = raw.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new BoundaryParseError(
      "Pull request payload requires positive integer number",
    );
  }
  const headSha =
    typeof raw.headSha === "string"
      ? raw.headSha
      : typeof raw.headRefOid === "string"
        ? raw.headRefOid
        : isRecord(raw.head) && typeof raw.head.sha === "string"
          ? raw.head.sha
          : "";
  if (headSha.trim().length === 0) {
    throw new BoundaryParseError("Pull request payload requires headSha");
  }
  const baseRef =
    typeof raw.baseRef === "string"
      ? raw.baseRef
      : typeof raw.baseRefName === "string"
        ? raw.baseRefName
        : isRecord(raw.base) && typeof raw.base.ref === "string"
          ? raw.base.ref
          : "main";

  return {
    number,
    headSha: headSha.trim(),
    baseRef,
    state: normalizePrState(raw.state),
    isDraft: Boolean(raw.isDraft ?? raw.draft),
    mergeable: normalizeMergeable(raw.mergeable),
    reviewDecision: normalizeReviewDecision(
      raw.reviewDecision ?? raw.review_decision,
    ),
    checks: parseChecks(raw.checks),
    unresolvedThreads: parseReviewThreads(
      raw.unresolvedThreads ?? raw.reviewThreads,
    ),
    hadPreviousPassingCi: Boolean(raw.hadPreviousPassingCi),
    ownerGatePending: Boolean(raw.ownerGatePending),
  };
}

function blockedVerdict(
  pr: PrSnapshotIR,
  tier: "conflicts" | "threads" | "ci" | "merge-gate",
  reasons: readonly string[],
): PrVerdict {
  return Object.freeze({
    status: "BLOCKED" as const,
    exitCode: TIER_EXIT_CODE[tier],
    number: pr.number,
    headSha: pr.headSha,
    tier,
    reasons: Object.freeze([...reasons]),
    hadPreviousPassingCi: pr.hadPreviousPassingCi,
  });
}

/**
 * Evaluate a single PR snapshot into a proof-carrying verdict.
 */
export function evaluatePrReadiness(pr: PrSnapshotIR): PrVerdict {
  if (pr.state !== "OPEN") {
    return blockedVerdict(pr, "merge-gate", [`PR is ${pr.state}, not OPEN`]);
  }
  if (pr.mergeable === "CONFLICTING") {
    return blockedVerdict(pr, "conflicts", ["merge conflict with base branch"]);
  }
  if (pr.unresolvedThreads.length > 0) {
    return blockedVerdict(
      pr,
      "threads",
      pr.unresolvedThreads.map((t) =>
        t.path
          ? `unresolved thread ${t.id} on ${t.path}`
          : `unresolved thread ${t.id}`,
      ),
    );
  }
  const failingChecks = pr.checks.filter(
    (c) => c.kind === "check" && c.state === "FAILURE",
  );
  if (failingChecks.length > 0) {
    return blockedVerdict(
      pr,
      "ci",
      failingChecks.map((c) => `${c.name} failed`),
    );
  }
  if (pr.isDraft) {
    return blockedVerdict(pr, "merge-gate", ["PR is still a draft"]);
  }
  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    return blockedVerdict(pr, "merge-gate", ["review requested changes"]);
  }
  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    return blockedVerdict(pr, "merge-gate", ["review approval required"]);
  }

  const pendingChecks = pr.checks
    .filter((c) => c.kind === "check" && c.state === "PENDING")
    .map((c) => c.name);
  if (
    pendingChecks.length > 0 ||
    pr.ownerGatePending ||
    pr.mergeable === "UNKNOWN"
  ) {
    return Object.freeze({
      status: "WAITING" as const,
      exitCode: 6 as const,
      number: pr.number,
      headSha: pr.headSha,
      pendingChecks: Object.freeze(pendingChecks),
      ownerGatePending: pr.ownerGatePending,
    });
  }

  const cleanChecks = pr.checks.filter(
    (
      c,
    ): c is CheckRunIR & {
      readonly state: "SUCCESS" | "SKIPPED" | "NEUTRAL";
    } => CLEAN_STATES.has(c.state),
  );
  if (cleanChecks.length !== pr.checks.length) {
    return blockedVerdict(pr, "ci", ["unproven check state"]);
  }

  const ci: CiClean = Object.freeze({
    status: "clean" as const,
    checks: Object.freeze(cleanChecks),
  });
  const ready: ReadyPr = Object.freeze({
    status: "READY" as const,
    exitCode: 0 as const,
    number: pr.number,
    headSha: pr.headSha,
    proof: Object.freeze({
      mergeability: "clear" as const,
      threads: Object.freeze([] as const),
      ci,
      gate: Object.freeze({
        state: "OPEN" as const,
        isDraft: false as const,
        ownerGatePending: false as const,
        reviewDecision: pr.reviewDecision,
      }),
    }),
  });
  return ready;
}

/**
 * Evaluate an ordered stack of PRs (base-most first) and identify the lowest
 * unmerged frontier PR so upstack noise never masks the bottleneck.
 */
export function evaluateStackFrontier(
  stack: readonly PrSnapshotIR[],
): StackFrontierVerdict {
  const verdicts = stack.map(evaluatePrReadiness);
  let frontierPr: number | null = null;
  for (const verdict of verdicts) {
    if (verdict.status !== "READY") {
      frontierPr = verdict.number;
      break;
    }
  }
  return Object.freeze({
    frontierPr,
    verdicts: Object.freeze(verdicts),
  });
}
