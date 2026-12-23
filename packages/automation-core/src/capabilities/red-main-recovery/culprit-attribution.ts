/**
 * Pure red-`main` failure confirmation and first-parent culprit attribution.
 * Vendor-agnostic and repository-agnostic; zero Node builtins, zero I/O.
 */

import type {
  CommitCheckStatus,
  CulpritAttributionResult,
  FailureConfirmationResult,
  FirstParentCommitEntry,
  RunAttemptEvidence,
  WorkflowJobEvidence,
} from "./types.ts";

const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
  "action_required",
]);

const FAILED_RUN_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);

/**
 * Whether a whole workflow run failed. A run that was cancelled, skipped, neutral,
 * stale or waiting for approval says nothing about the commit.
 */
export function isFailedRunConclusion(conclusion: string): boolean {
  return FAILED_RUN_CONCLUSIONS.has(conclusion);
}

const AGGREGATE_GATE_NAMES = new Set(["CI Status", "ci-status"]);

/**
 * Extract normalized failing check names from workflow jobs, omitting wrapper
 * gate jobs like `CI Status` when specific underlying check jobs also failed.
 */
export function extractFailingCheckNames(
  jobs: readonly WorkflowJobEvidence[],
): readonly string[] {
  const failed = jobs.filter((job) =>
    FAILED_CONCLUSIONS.has(job.conclusion.trim().toLowerCase()),
  );
  const specificFailed = failed.filter(
    (job) => !AGGREGATE_GATE_NAMES.has(job.name.trim()),
  );
  const chosen = specificFailed.length > 0 ? specificFailed : failed;
  const names = new Set<string>();
  for (const job of chosen) {
    const cleanName = job.name.trim();
    if (cleanName === "") continue;
    names.add(cleanName);
    for (const step of job.failedSteps ?? []) {
      const cleanStep = step.trim();
      if (cleanStep !== "") {
        names.add(`${cleanName}: ${cleanStep}`);
      }
    }
  }
  return Object.freeze([...names].sort((a, b) => a.localeCompare(b)));
}

function intersectChecks(
  first: readonly string[],
  second: readonly string[],
): readonly string[] {
  const secondSet = new Set(second);
  return Object.freeze(first.filter((name) => secondSet.has(name)));
}

/**
 * Confirm that a red-`main` failure is persistent rather than a transient flake
 * by requiring at least one overlapping failing check across re-run attempts.
 */
export function confirmPersistentFailure(
  firstAttempt: RunAttemptEvidence,
  latestAttempt?: RunAttemptEvidence | null,
): FailureConfirmationResult {
  if (!latestAttempt || latestAttempt.attempt < 2) {
    return Object.freeze({
      confirmed: false,
      reason: "no re-run of the failed workflow completed",
      overlappingChecks: Object.freeze([]),
    });
  }
  if (firstAttempt.conclusion !== "failure") {
    return Object.freeze({
      confirmed: false,
      reason: `attempt 1 concluded ${firstAttempt.conclusion}, not failure`,
      overlappingChecks: Object.freeze([]),
    });
  }
  if (latestAttempt.conclusion !== "failure") {
    return Object.freeze({
      confirmed: false,
      reason: `attempt ${latestAttempt.attempt} concluded ${latestAttempt.conclusion}, not failure`,
      overlappingChecks: Object.freeze([]),
    });
  }
  const overlapping = intersectChecks(
    firstAttempt.failingChecks,
    latestAttempt.failingChecks,
  );
  if (overlapping.length === 0) {
    return Object.freeze({
      confirmed: false,
      reason: "re-run failed in a disjoint set of checks from attempt 1",
      overlappingChecks: Object.freeze([]),
    });
  }
  return Object.freeze({
    confirmed: true,
    reason: `attempts 1 and ${latestAttempt.attempt} both failed on ${overlapping.length} check(s)`,
    overlappingChecks: overlapping,
  });
}

/**
 * Classify a commit's check run evidence relative to the failing head checks.
 */
export function classifyCommitStatus(params: {
  readonly conclusion: string | null;
  readonly firstAttempt?: RunAttemptEvidence | null | undefined;
  readonly latestAttempt?: RunAttemptEvidence | null | undefined;
  readonly headFailingChecks: readonly string[];
  readonly requireConfirmedRerun?: boolean | undefined;
}): CommitCheckStatus {
  if (!params.conclusion) return "untested";
  if (params.conclusion === "success") return "green";
  if (params.conclusion !== "failure") return "untested";
  if (!params.requireConfirmedRerun) {
    const firstChecks = params.firstAttempt?.failingChecks ?? [];
    return intersectChecks(firstChecks, params.headFailingChecks).length > 0
      ? "red"
      : "red-unconfirmed";
  }
  if (!params.firstAttempt) return "red-unconfirmed";
  const confirmation = confirmPersistentFailure(
    params.firstAttempt,
    params.latestAttempt,
  );
  if (!confirmation.confirmed) return "red-unconfirmed";
  return intersectChecks(
    confirmation.overlappingChecks,
    params.headFailingChecks,
  ).length > 0
    ? "red"
    : "red-unconfirmed";
}

/**
 * Build the oldest-to-newest first-parent commit range from `(baseGreenSha, headRedSha]`.
 * Returns `null` if `baseGreenSha` is not reachable within `limit` first-parent hops.
 */
export function buildFirstParentRange(params: {
  readonly baseGreenSha: string;
  readonly headRedSha: string;
  readonly commits: readonly FirstParentCommitEntry[];
  readonly limit?: number | undefined;
}): readonly string[] | null {
  const limit = Math.max(1, Math.trunc(params.limit ?? 50));
  const parentOf = new Map<string, string | null>();
  for (const commit of params.commits) {
    parentOf.set(commit.sha, commit.parentSha);
  }
  const range: string[] = [];
  let cursor: string | null | undefined = params.headRedSha;
  while (cursor && cursor !== params.baseGreenSha) {
    if (!parentOf.has(cursor) || range.length >= limit) {
      return null;
    }
    range.unshift(cursor);
    cursor = parentOf.get(cursor);
  }
  return cursor === params.baseGreenSha ? Object.freeze(range) : null;
}

function explainMissingCulprit(
  range: readonly string[],
  transitions: readonly string[],
  untested: readonly string[],
): string {
  if (range.length === 0) {
    return "the failed commit is also the last green commit, so no commit between them can be the cause";
  }
  if (transitions.length > 1) {
    return `ambiguous attribution: ${transitions.length} independent green-to-red transitions`;
  }
  if (untested.length > 0) {
    const candidates = range.map((sha) => sha.slice(0, 12)).join(", ");
    return `ambiguous attribution: ${range.length} commits since the last green run (${candidates}), and ${untested.length} of them had no run of their own`;
  }
  return "no green-to-red first-parent transition found in evidence range";
}

/**
 * Attribute a unique culprit commit where first-parent status transitions from
 * `green` to `red`. Fails closed (`culpritSha: null`) if zero or multiple transitions exist.
 */
export function attributeRedMainCulprit(params: {
  readonly baseGreenSha: string;
  readonly range: readonly string[];
  readonly statusesBySha: Readonly<Record<string, CommitCheckStatus>>;
}): CulpritAttributionResult {
  const statusOf = (sha: string): CommitCheckStatus =>
    sha === params.baseGreenSha
      ? "green"
      : (params.statusesBySha[sha] ?? "untested");

  const transitions: string[] = [];
  const untested: string[] = [];
  for (let i = 0; i < params.range.length; i += 1) {
    const sha = params.range[i] ?? "";
    const prev = i === 0 ? params.baseGreenSha : (params.range[i - 1] ?? "");
    const currStatus = statusOf(sha);
    if (currStatus === "untested") {
      untested.push(sha);
    }
    if (currStatus === "red" && statusOf(prev) === "green") {
      transitions.push(sha);
    }
  }

  if (transitions.length === 1) {
    return Object.freeze({
      culpritSha: transitions[0] ?? null,
      transitions: Object.freeze(transitions),
      untested: Object.freeze(untested),
      reason: "unique green-to-red first-parent transition attributed",
    });
  }

  return Object.freeze({
    culpritSha: null,
    transitions: Object.freeze(transitions),
    untested: Object.freeze(untested),
    reason: explainMissingCulprit(params.range, transitions, untested),
  });
}
