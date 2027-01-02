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
}

export interface AdHocGaps {
  readonly unfinished: readonly string[];
  readonly failed: readonly string[];
  readonly unverified: readonly string[];
}

export const NO_GAPS: AdHocGaps = Object.freeze({ unfinished: [], failed: [], unverified: [] });

const REPORT_FAILURES = new Set(["schema-invalid", "review-unposted"]);

function describeStop({ agentOutcome, failureClass, maxTurns }: AgentStop): string {
  if (agentOutcome === "success" || REPORT_FAILURES.has(failureClass ?? "")) {
    return "The agent wrote no valid report.";
  }
  if (failureClass === "max-turns") {
    return `The agent stopped at its limit of ${maxTurns ? `${safeProse(maxTurns)} ` : ""}turns.`;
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

function describeChecks(
  checks: readonly AdHocCheck[],
  wanted: AdHocCheck["result"],
): readonly string[] {
  return checks.filter(({ result }) => result === wanted).map(describeCheck);
}

function listMissingChecks(checks: readonly AdHocCheck[]): readonly string[] {
  return checks.length === 0
    ? ["Checks not run: the agent reported none."]
    : describeChecks(checks, "not-run");
}

export function describeOpenWork(output: AdHocStructuredOutput): readonly string[] {
  return [
    ...listRemainingWork(output),
    ...describeChecks(output.checks, "failed"),
    ...listMissingChecks(output.checks),
  ];
}

function listUnverified(
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): string[] {
  return [
    ...listMissingChecks(output?.checks ?? []),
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
    failed: describeChecks(output?.checks ?? [], "failed"),
    unverified: listUnverified(output, benchmarkGate),
  };
}
