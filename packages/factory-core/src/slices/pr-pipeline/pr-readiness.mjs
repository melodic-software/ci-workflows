/**
 * Pure Policy Pass: evaluates PR snapshots into proof-carrying ReadyPr / BlockedPr / WaitingPr
 * verdicts and computes the tier-major stack frontier (`conflicts -> threads -> ci -> merge-gate`).
 * Zero I/O, zero external imports.
 */

/** @typedef {import("../../shared/types.js").BlockedPr} BlockedPr */
/** @typedef {import("../../shared/types.js").CiClean} CiClean */
/** @typedef {import("../../shared/types.js").PrSnapshotIR} PrSnapshotIR */
/** @typedef {import("../../shared/types.js").PrVerdict} PrVerdict */
/** @typedef {import("../../shared/types.js").ReadyPr} ReadyPr */
/** @typedef {import("../../shared/types.js").StackFrontierVerdict} StackFrontierVerdict */
/** @typedef {import("../../shared/types.js").WaitingPr} WaitingPr */

const CLEAN_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/** @type {Readonly<Record<"conflicts" | "threads" | "ci" | "merge-gate", 2 | 3 | 4 | 5>>} */
const TIER_EXIT_CODE = Object.freeze({
  conflicts: 2,
  threads: 3,
  ci: 4,
  "merge-gate": 5,
});

/**
 * Evaluate a single PR snapshot into a proof-carrying verdict.
 * Blocker precedence follows tier-major order: conflicts -> threads -> ci -> merge-gate.
 * @param {PrSnapshotIR} pr
 * @returns {PrVerdict}
 */
export function evaluatePrReadiness(pr) {
  if (pr.state !== "OPEN") {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate",
      reasons: Object.freeze([`PR is ${pr.state}, not OPEN`]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.mergeable === "CONFLICTING") {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE.conflicts,
      number: pr.number,
      headSha: pr.headSha,
      tier: "conflicts",
      reasons: Object.freeze(["merge conflict with base branch"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.unresolvedThreads.length > 0) {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE.threads,
      number: pr.number,
      headSha: pr.headSha,
      tier: "threads",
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
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE.ci,
      number: pr.number,
      headSha: pr.headSha,
      tier: "ci",
      reasons: Object.freeze(failingChecks.map((c) => `${c.name} failed`)),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.isDraft) {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate",
      reasons: Object.freeze(["PR is still a draft"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate",
      reasons: Object.freeze(["review requested changes"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE["merge-gate"],
      number: pr.number,
      headSha: pr.headSha,
      tier: "merge-gate",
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
      status: "WAITING",
      exitCode: 6,
      number: pr.number,
      headSha: pr.headSha,
      pendingChecks: Object.freeze(pendingChecks),
      ownerGatePending: pr.ownerGatePending,
    });
  }

  const cleanChecks = pr.checks.filter(
    /** @returns {c is import("../../shared/types.js").CheckRunIR & { readonly state: "SUCCESS" | "SKIPPED" | "NEUTRAL" }} */
    (c) => CLEAN_STATES.has(c.state),
  );
  if (cleanChecks.length !== pr.checks.length) {
    return Object.freeze({
      status: "BLOCKED",
      exitCode: TIER_EXIT_CODE.ci,
      number: pr.number,
      headSha: pr.headSha,
      tier: "ci",
      reasons: Object.freeze(["unproven check state"]),
      hadPreviousPassingCi: pr.hadPreviousPassingCi,
    });
  }

  /** @type {CiClean} */
  const ci = Object.freeze({
    status: "clean",
    checks: Object.freeze(cleanChecks),
  });

  /** @type {ReadyPr} */
  return Object.freeze({
    status: "READY",
    exitCode: 0,
    number: pr.number,
    headSha: pr.headSha,
    proof: Object.freeze({
      mergeability: "clear",
      threads: Object.freeze([]),
      ci,
      gate: Object.freeze({
        state: "OPEN",
        isDraft: false,
        ownerGatePending: false,
        reviewDecision: pr.reviewDecision,
      }),
    }),
  });
}

/**
 * Evaluate an ordered stack of PRs (bottom-most/base-most first) and identify
 * the lowest unmerged frontier PR so upstack noise never masks the bottleneck.
 * @param {readonly PrSnapshotIR[]} stack
 * @returns {StackFrontierVerdict}
 */
export function evaluateStackFrontier(stack) {
  const verdicts = stack.map(evaluatePrReadiness);
  let frontierPr = null;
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
