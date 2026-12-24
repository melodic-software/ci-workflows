import workflowCommands from "#scripts/workflow-commands";

/** Job-log error lines for the harness problems of a failed run that used no turns and hands off to no fallback. */
export function zeroTurnErrorLines(params: {
  readonly isSuccess: boolean;
  readonly handoff: boolean;
  readonly turnsUsed: number;
  readonly harnessProblems: readonly string[];
}): readonly string[] {
  if (params.isSuccess || params.handoff || params.turnsUsed > 0) {
    return [];
  }
  return params.harnessProblems.map(
    (problem) => `::error::${workflowCommands.escapeData(problem)}\n`,
  );
}

/**
 * A leg whose structured output was refused before it stopped at a limit has the failure class
 * `schema-invalid`, so its outcome message doesn't mention the limit. This warning does.
 */
export function refusedThenStoppedWarning(
  failureClass: string | undefined,
  handoffReason: string,
  handoff: boolean,
): string {
  if (failureClass !== "schema-invalid" || handoffReason === "") return "";
  const next = handoff
    ? "the second credential runs next"
    : "re-run all jobs once usage is available again";
  return `::warning::the structured output was refused, then the leg stopped (${handoffReason}); ${next}\n`;
}
