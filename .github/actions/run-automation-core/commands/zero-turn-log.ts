import workflowCommands from "#scripts/workflow-commands";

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
