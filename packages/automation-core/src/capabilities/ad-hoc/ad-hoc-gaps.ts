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
  readonly unproven: readonly string[];
}

export const NO_GAPS: AdHocGaps = Object.freeze({ unfinished: [], unproven: [] });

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

function listUnfinished(stop: AgentStop, output: AdHocStructuredOutput | null): string[] {
  const remaining = (output?.remaining_work ?? []).map((work) => `Left to do: ${safeProse(work)}`);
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

function listUnproven(
  output: AdHocStructuredOutput | null,
  benchmarkGate: BenchmarkGateEvaluation,
): string[] {
  const checks = output?.checks ?? [];
  const open = [
    ...checks.filter(({ result }) => result === "failed"),
    ...checks.filter(({ result }) => result === "not-run"),
  ];
  return [
    ...open.map(describeCheck),
    ...(checks.length === 0 ? ["Checks not run: the agent reported none."] : []),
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
): AdHocGaps {
  return {
    unfinished: listUnfinished(stop, output),
    unproven: listUnproven(output, benchmarkGate),
  };
}
