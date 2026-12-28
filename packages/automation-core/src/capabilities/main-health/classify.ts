import { isFailedRunConclusion } from "#shared/code-hosting/index.ts";
import { SHA_PATTERN } from "#shared/kernel/index.ts";

export const MAIN_HEALTH = Object.freeze({
  QUEUE_VALIDATED: "queue_validated",
  TESTED_ON_MAIN: "tested_on_main",
  CANDIDATE_FAILED: "candidate_failed",
  MAIN_FAILED: "main_failed",
  SUPERSEDED: "superseded",
  UNVERIFIED: "unverified",
  STALE: "stale",
} as const);
export type MainHealth = (typeof MAIN_HEALTH)[keyof typeof MAIN_HEALTH];

export const MAIN_CHECK_EVENTS: readonly string[] = Object.freeze(["push", "schedule"]);
const QUEUE_EVENT = "merge_group";
const PASS = "success";

export interface MainCheck {
  readonly id: number;
  readonly attempt: number;
  readonly event: string;
  readonly sha: string;
  readonly conclusion: string | null;
  readonly completedAt: string;
}

/**
 * Evidence for one commit, repository and gate. The caller has checked that the runs belong to them
 * and are finished.
 */
export interface MainLanding {
  readonly sha: string;
  /** False for a candidate in the merge queue. */
  readonly landed: boolean;
  readonly tipSha?: string;
  /** True when the owner bypassed the queue; then only a run on main counts as evidence. */
  readonly bypassed?: boolean;
  readonly runs: readonly MainCheck[];
  /** The last due time, with any delivery grace, and the last run seen. Leave out without a schedule. */
  readonly cron?: { readonly expectedAt: string; readonly observedAt?: string };
}

function validAttempt(run: MainCheck, previous?: MainCheck): boolean {
  return (
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.attempt) &&
    run.attempt > 0 &&
    Number.isFinite(Date.parse(run.completedAt)) &&
    (!previous ||
      (previous.conclusion === run.conclusion &&
        previous.completedAt === run.completedAt &&
        previous.event === run.event))
  );
}

// Invariant: a cancelled, skipped or neutral rerun leaves the last result in place, and two different
// copies of one completed attempt make the evidence invalid.
function latestCheck(input: MainLanding, events: readonly string[]) {
  const attempts = new Map<string, MainCheck>();
  let latest: MainCheck | undefined;
  for (const run of input.runs) {
    if (!events.includes(run.event) || run.sha !== input.sha || !run.conclusion) continue;
    const key = `${run.id}:${run.attempt}`;
    if (!validAttempt(run, attempts.get(key))) return { valid: false } as const;
    attempts.set(key, run);
    const decisive = run.conclusion === PASS || isFailedRunConclusion(run.conclusion);
    if (run.event !== QUEUE_EVENT && !decisive) continue;
    if (!latest || compareCompletions(run, latest) > 0) latest = run;
  }
  return { valid: true, conclusion: latest?.conclusion } as const;
}

function compareCompletions(left: MainCheck, right: MainCheck): number {
  return (
    Date.parse(left.completedAt) - Date.parse(right.completedAt) ||
    left.id - right.id ||
    left.attempt - right.attempt
  );
}

/** Says how the merge queue covered a commit. Only a successful group at exactly that commit counts. */
export function classifyMainLanding(input: MainLanding): MainHealth {
  if (
    !SHA_PATTERN.test(input.sha) ||
    (input.tipSha !== undefined && !SHA_PATTERN.test(input.tipSha))
  ) {
    return MAIN_HEALTH.UNVERIFIED;
  }
  if (input.landed && input.tipSha !== undefined && input.sha !== input.tipSha) {
    return MAIN_HEALTH.SUPERSEDED;
  }
  const queue = latestCheck(input, [QUEUE_EVENT]);
  if (!queue.valid) return MAIN_HEALTH.UNVERIFIED;
  if (!input.landed && queue.conclusion && isFailedRunConclusion(queue.conclusion)) {
    return MAIN_HEALTH.CANDIDATE_FAILED;
  }
  return input.landed && !input.bypassed && queue.conclusion === PASS
    ? MAIN_HEALTH.QUEUE_VALIDATED
    : MAIN_HEALTH.UNVERIFIED;
}

/**
 * Adds the runs on main to the landing. A known failure is shown before a missed schedule, and a
 * missed schedule before a success. Keep both results in a history.
 */
export function classifyMainHealth(input: MainLanding): MainHealth {
  const landing = classifyMainLanding(input);
  if (
    !input.landed ||
    !SHA_PATTERN.test(input.sha) ||
    (input.tipSha !== undefined && input.tipSha !== input.sha)
  ) {
    return landing;
  }
  const main = latestCheck(input, MAIN_CHECK_EVENTS);
  if (!main.valid) return MAIN_HEALTH.UNVERIFIED;
  if (main.conclusion && isFailedRunConclusion(main.conclusion)) return MAIN_HEALTH.MAIN_FAILED;
  if (input.cron) {
    const { observedAt, expectedAt } = input.cron;
    if (!observedAt || !(Date.parse(observedAt) >= Date.parse(expectedAt)))
      return MAIN_HEALTH.STALE;
  }
  return main.conclusion === PASS ? MAIN_HEALTH.TESTED_ON_MAIN : landing;
}
