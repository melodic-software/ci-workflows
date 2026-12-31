export const LIMIT_FAILURE_CLASSES: ReadonlySet<string> = new Set(["rate-limit", "credit-stop"]);

export interface RunOutcome {
  readonly result?: string | undefined;
  readonly failureClass?: string | undefined;
  readonly laneClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly resetsAt?: string | null | undefined;
}

export interface LimitRefusal {
  readonly resetsAt: string | null;
}

export function failureClassOf(run: RunOutcome): string {
  return String(run.failureClass || run.laneClass || "").trim();
}

export function hasFailed(run: RunOutcome): boolean {
  return run.result === "failure" || run.result === "cancelled";
}

// Why: one login that is free again is enough to start again.
export function earliestReset(runs: readonly RunOutcome[] = []): string | null {
  const times = runs.map((run) => Date.parse(run?.resetsAt ?? "")).filter(Number.isFinite);
  return times.length === 0 ? null : new Date(Math.min(...times)).toISOString();
}

export function describeWait({ resetsAt }: Pick<RunOutcome, "resetsAt">): string {
  return resetsAt
    ? `Waits for quota until ${resetsAt.replace(/\.\d+Z$/u, "Z")}`
    : "Waits for quota, end unknown";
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
  return stopped.every((run) => LIMIT_FAILURE_CLASSES.has(failureClassOf(run)))
    ? { resetsAt: earliestReset(stopped) }
    : undefined;
}
