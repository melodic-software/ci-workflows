const FAILED_RUN_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);

export function isFailedRunConclusion(conclusion: string): boolean {
  return FAILED_RUN_CONCLUSIONS.has(conclusion);
}
