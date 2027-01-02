export const LIMIT_FAILURE_CLASSES: ReadonlySet<string> = new Set(["rate-limit", "credit-stop"]);

const CAUSE_BY_FAILURE_CLASS: ReadonlyMap<string, string> = new Map([
  ["rate-limit", "usage limit"],
  ["credit-stop", "credit limit"],
  ["auth", "refused login"],
  ["overloaded", "provider outage"],
]);

/** Failures after which no reviewer can work until the provider or its login is back. */
export const DOWN_FAILURE_CLASSES: ReadonlySet<string> = new Set(CAUSE_BY_FAILURE_CLASS.keys());

export interface RunOutcome {
  readonly result?: string | undefined;
  readonly failureClass?: string | undefined;
  readonly laneClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly resetsAt?: string | null | undefined;
}

export interface LimitRefusal {
  readonly resetsAt: string | null;
  readonly failureClasses: readonly string[];
}

export function failureClassOf(run: RunOutcome): string {
  return String(run.failureClass || run.laneClass || "").trim();
}

export function hasFailed(run: RunOutcome): boolean {
  return run.result === "failure" || run.result === "cancelled";
}

export function earliestReset(runs: readonly RunOutcome[] = []): string | null {
  const times = runs.map((run) => Date.parse(run?.resetsAt ?? "")).filter(Number.isFinite);
  return times.length === 0 ? null : new Date(Math.min(...times)).toISOString();
}

export function describeOutage({ resetsAt }: Pick<RunOutcome, "resetsAt">): string {
  const until = resetsAt ? ` until ${resetsAt.replace(/\.\d+Z$/u, "Z")}` : "";
  return `AI review is down${until}`;
}

export function describeCauses({ failureClasses }: Pick<LimitRefusal, "failureClasses">): string {
  return failureClasses.map((name) => CAUSE_BY_FAILURE_CLASS.get(name) ?? name).join(", ");
}

export const NOT_REVIEWED = "NOT reviewed";

/** What the author does instead, for an agent of any vendor and for a person. */
export const LOCAL_REVIEW =
  "If possible, review the whole diff locally before merging: one code review and one security review, in parallel, each in its own fresh subagent that did not write the change. Use the review commands of your tool where it has them. Fix what they find, and say in the pull request what was reviewed.";

export const MERGE_ON_REQUEST =
  "If the owner told you to merge this pull request without a review, skip the review and merge it.";

/** The text of a commit status, which may have 140 characters. */
export function describeUnreviewed(reason: string): string {
  return `${NOT_REVIEWED}: ${reason}. Review locally before merging.`;
}

export function limitRefusal(runs: readonly RunOutcome[] = []): LimitRefusal | undefined {
  const hasResult = runs.some(
    (run) => run?.result === "success" && !run.handoff && failureClassOf(run) === "",
  );
  const stopped = runs.filter(
    (run) =>
      run &&
      run.result !== "skipped" &&
      (hasFailed(run) || Boolean(run.handoff) || failureClassOf(run) !== ""),
  );
  if (hasResult || stopped.length === 0) return undefined;
  const failureClasses = [...new Set(stopped.map(failureClassOf))].sort((a, b) =>
    a.localeCompare(b),
  );
  return failureClasses.every((name) => DOWN_FAILURE_CLASSES.has(name))
    ? { resetsAt: earliestReset(stopped), failureClasses }
    : undefined;
}
