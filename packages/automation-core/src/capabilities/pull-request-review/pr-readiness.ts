/**
 * Pure Policy Pass: evaluates PR snapshots into proof-carrying ReadyPr / BlockedPr / WaitingPr
 * verdicts and computes the tier-major stack frontier (`conflicts -> threads -> ci -> merge-gate`).
 * Zero I/O, zero external imports.
 */

import type {
  CheckRunIR,
  CiClean,
  PrSnapshotIR,
  PrVerdict,
  ReadyPr,
  StackFrontierVerdict,
} from "#shared/kernel/index.ts";

const CLEAN_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

const TIER_EXIT_CODE: Readonly<
  Record<"conflicts" | "threads" | "ci" | "merge-gate", 2 | 3 | 4 | 5>
> = Object.freeze({
  conflicts: 2,
  threads: 3,
  ci: 4,
  "merge-gate": 5,
});

/**
 * Evaluate a single PR snapshot into a proof-carrying verdict.
 * Blocker precedence follows tier-major order: conflicts -> threads -> ci -> merge-gate.
 */
export function evaluatePrReadiness(pr: PrSnapshotIR): PrVerdict {
  if (pr.state !== "OPEN") {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate" as const,
      reasons: Object.freeze([`PR is ${pr.state}, not OPEN`]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.mergeable === "CONFLICTING") {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE.conflicts,
      number: pr.number,
      headSha: pr.headSha,
      tier: "conflicts" as const,
      reasons: Object.freeze(["merge conflict with base branch"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.unresolvedThreads.length > 0) {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE.threads,
      number: pr.number,
      headSha: pr.headSha,
      tier: "threads" as const,
      reasons: Object.freeze(
        pr.unresolvedThreads.map((t) =>
          t.path
            ? `unresolved thread ${t.id} on ${t.path}`
            : `unresolved thread ${t.id}`,
        ),
      ),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  const failingChecks = pr.checks.filter(
    (c) => c.kind === "check" && c.state === "FAILURE",
  );
  if (failingChecks.length > 0) {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE.ci,
      number: pr.number,
      headSha: pr.headSha,
      tier: "ci" as const,
      reasons: Object.freeze(failingChecks.map((c) => `${c.name} failed`)),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.isDraft) {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate" as const,
      reasons: Object.freeze(["PR is still a draft"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate" as const,
      reasons: Object.freeze(["review requested changes"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate" as const,
      reasons: Object.freeze(["review approval required"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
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
    return Object.freeze({
      status: "BLOCKED" as const,
      exitCode: TIER_EXIT_CODE.ci,
      number: pr.number,
      headSha: pr.headSha,
      tier: "ci" as const,
      reasons: Object.freeze(["unproven check state"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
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
 * Evaluate an ordered stack of PRs (bottom-most/base-most first) and identify
 * the lowest unmerged frontier PR so upstack noise never masks the bottleneck.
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
