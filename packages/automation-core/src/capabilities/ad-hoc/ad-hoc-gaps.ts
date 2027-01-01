import { MAX_SUBAGENTS_SETTING } from "#shared/kernel/index.ts";

import type {
  AdHocCheck,
  AdHocStructuredOutput,
  BenchmarkGateEvaluation,
} from "./ad-hoc-output.ts";
import { safeCodeSpan, safeProse } from "./ad-hoc-prose.ts";

export interface AgentStop {
  readonly agentOutcome: string;
  readonly failureClass?: string | undefined;
  readonly maxTurns?: string | undefined;
  readonly maxSubagents?: number | undefined;
}

export interface AdHocGaps {
  readonly unfinished: readonly string[];
  readonly unproven: readonly string[];
}

export const NO_GAPS: AdHocGaps = Object.freeze({ unfinished: [], unproven: [] });

const REPORT_FAILURES = new Set(["schema-invalid", "review-unposted"]);

const limitOf = (count: string | number | undefined, unit: string): string =>
  `limit of ${count ? `${safeProse(String(count))} ` : ""}${unit}`;

function describeStop({ agentOutcome, failureClass, maxTurns, maxSubagents }: AgentStop): string {
  if (agentOutcome === "success" || REPORT_FAILURES.has(failureClass ?? "")) {
    return "The agent wrote no valid report.";
  }
  if (failureClass === "max-turns") {
    return `The agent stopped at its ${limitOf(maxTurns, "turns")}.`;
  }
  if (failureClass === "subagent-limit") {
    return `The agent was stopped by its ${limitOf(maxSubagents, "subagents")}, the setting \`${MAX_SUBAGENTS_SETTING}\` of \`automation.json\`.`;
  }
  if (failureClass === "timeout") return "The agent stopped at its time limit.";
  return `The agent stopped before it was done (\`${safeCodeSpan(failureClass || agentOutcome || "unknown")}\`).`;
}

function listRemainingWork(output: AdHocStructuredOutput | null): string[] {
  return (output?.remaining_work ?? []).map((work) => `Left to do: ${safeProse(work)}`);
}

function listUnfinished(stop: AgentStop, output: AdHocStructuredOutput | null): string[] {
  const remaining = listRemainingWork(output);
  if (stop.agentOutcome === "success" && output !== null) return remaining;
  return [
    describeStop(stop),
    ...(remaining.length > 0
      ? remaining
      : ["What is left is not known. Compare the change with the task."]),
  ];
}

function describeCheck({ command, result, detail }: AdHocCheck): string {
  const check = `\`${safeCodeSpan(command)}\``;
  const reason = safeProse(detail);
  return result === "failed"
    ? `Checks failed: ${check}${reason ? `: ${reason}` : ""}`
    : `Checks not run: ${check}, because ${reason || "the agent gave no reason"}`;
}

function listOpenChecks(checks: readonly AdHocCheck[]): string[] {
  if (checks.length === 0) return ["Checks not run: the agent reported none."];
  return [
    ...checks.filter(({ result }) => result === "failed"),
    ...checks.filter(({ result }) => result === "not-run"),
  ].map(describeCheck);
}

export function describeOpenWork(output: AdHocStructuredOutput): readonly string[] {
  return [...listRemainingWork(output), ...listOpenChecks(output.checks)];
}

function listUnproven(
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): string[] {
  const checks = output?.checks ?? [];
  return [
    ...listOpenChecks(checks),
    ...(benchmarkGate.passed ? [] : [`Speedup not proven: ${safeProse(benchmarkGate.reason)}`]),
    ...(output && output.status !== "changes-proposed"
      ? [`The agent reported \`${output.status}\`, but it left this change.`]
      : []),
  ];
}

export function findGaps(
  stop: AgentStop,
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
  omission = "",
): AdHocGaps {
  return {
    unfinished: [
      ...listUnfinished(stop, output),
      ...(omission ? [`Not published: ${safeProse(omission)}`] : []),
    ],
    unproven: listUnproven(output, benchmarkGate),
  };
}
