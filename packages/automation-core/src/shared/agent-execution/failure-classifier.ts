import {
  DOWN_FAILURE_CLASSES,
  type FailureClass,
  type HandoffReason,
  type HarnessId,
  type HarnessProblemEntry,
  type StopReason,
} from "#shared/kernel/index.ts";
import { formatHarnessProblemText } from "#shared/telemetry/index.ts";

export interface ClassifiedExecutionFailure {
  readonly failureClass: FailureClass;
  readonly stopReason: StopReason;
  readonly handoffReason?: HandoffReason | undefined;
  readonly retryable: boolean;
  readonly summary: string;
}

interface ClassificationRule {
  readonly pattern: RegExp;
  readonly failureClass: FailureClass;
  readonly stopReason: StopReason;
  readonly retryable: boolean;
  readonly summary: string;
}

const FAILURE_RULES: readonly ClassificationRule[] = Object.freeze([
  {
    pattern:
      /\b(?:credit balance is too low|insufficient[_ ]quota|out of credits|billing hard limit|exceeded your current quota|you have reached your specified (?:workspace )?api usage limits|you have reached your api usage limits|enforced_spend_limit_reached)\b/iu,
    failureClass: "credit-stop",
    stopReason: "budget-exhausted",
    retryable: false,
    summary: "Provider credit balance or billing quota exhausted",
  },
  {
    pattern:
      /\b(?:invalid api key|unauthorized|authentication failed|oauth token expired|token has been revoked|401 unauthorized|403 forbidden|payment required|missing credential)\b/iu,
    failureClass: "auth",
    stopReason: "auth-failed",
    retryable: false,
    summary: "Provider authentication or OAuth credential failed",
  },
  {
    pattern: /\b(?:sandbox_unavailable|bwrap:|bubblewrap|permission denied.*namespace|userns)\b/iu,
    failureClass: "sandbox-unavailable",
    stopReason: "policy-blocked",
    retryable: false,
    summary: "Required execution sandbox could not be initialized",
  },
  {
    pattern: /\b(?:bypassPermissions|policy[-_ ]blocked|disallowed tool|blocked by policy)\b/iu,
    failureClass: "policy-denied",
    stopReason: "policy-blocked",
    retryable: false,
    summary: "Invocation violated harness or capability policy",
  },
  {
    pattern:
      /\b(?:rate limit|429 too many requests|too many requests|usage limit reached|hit your (?:[\w-]+ ){1,3}limit|retry-after)\b/iu,
    failureClass: "rate-limit",
    stopReason: "rate-limited",
    retryable: true,
    summary: "Provider rate limit or concurrency limit hit",
  },
  {
    pattern: /\b(?:529 overloaded|overloaded_error|capacity exceeded|temporarily overloaded)\b/iu,
    failureClass: "overloaded",
    stopReason: "rate-limited",
    retryable: true,
    summary: "Upstream model service reported temporary overload",
  },
  {
    pattern: /\b(?:reached max turns|max_turns|turn limit reached)\b/iu,
    failureClass: "max-turns",
    stopReason: "max-turns",
    retryable: false,
    summary: "Agent reached maximum turn limit",
  },
  {
    pattern: /\b(?:schema validation failed|invalid structured output|did not match schema)\b/iu,
    failureClass: "schema-invalid",
    stopReason: "schema-invalid",
    retryable: false,
    summary: "Structured output failed JSON schema validation",
  },
  {
    pattern: /\b(?:command not found|enoent|npm err!.*install|missing binary)\b/iu,
    failureClass: "install-failed",
    stopReason: "tool-error",
    retryable: false,
    summary: "Harness CLI or tool dependency is missing or failed to install",
  },
]);

export function handoffReasonForFailureClass(
  failureClass: FailureClass | undefined,
): HandoffReason | undefined {
  switch (failureClass) {
    case "credit-stop":
      return "credit-stop";
    case "auth":
    case "credential-stop":
    case "no-credential":
      return "auth";
    case "rate-limit":
    case "overloaded":
      return "limit-stop";
    default:
      return undefined;
  }
}

const CLASS_BY_API_STATUS: ReadonlyMap<number, FailureClass> = new Map([
  [401, "auth"],
  [402, "auth"],
  [403, "auth"],
  [429, "rate-limit"],
  [500, "overloaded"],
  [502, "overloaded"],
  [503, "overloaded"],
  [504, "overloaded"],
  [529, "overloaded"],
]);

export interface HarnessFailureClassificationPolicy {
  readonly suppressTextMatchForAuthAndMaxTurns: boolean;
  readonly preferProblemsWhenApiErrorPresent: boolean;
}

const DEFAULT_HARNESS_FAILURE_POLICY: HarnessFailureClassificationPolicy = Object.freeze({
  suppressTextMatchForAuthAndMaxTurns: false,
  preferProblemsWhenApiErrorPresent: false,
});

interface HarnessReport {
  readonly harness?: HarnessId | undefined;
  readonly failureClassificationPolicy?: HarnessFailureClassificationPolicy | undefined;
  readonly stderr?: string | undefined;
  readonly harnessProblems?: readonly HarnessProblemEntry[] | undefined;
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected?: boolean | undefined;
  readonly outputCut?: "stdout" | "stderr" | undefined;
}

function resolveFailurePolicy(report: HarnessReport): HarnessFailureClassificationPolicy {
  return report.failureClassificationPolicy ?? DEFAULT_HARNESS_FAILURE_POLICY;
}

function textNaming(failureClass: FailureClass, report: HarnessReport): string {
  const stderr = report.stderr ?? "";
  const problems = (report.harnessProblems ?? []).map(formatHarnessProblemText).join("\n");
  const policy = resolveFailurePolicy(report);
  const isTurnOrHandoff =
    failureClass === "max-turns" || handoffReasonForFailureClass(failureClass) !== undefined;
  if (isTurnOrHandoff && policy.suppressTextMatchForAuthAndMaxTurns) {
    if (failureClass === "auth" || failureClass === "max-turns") {
      return "";
    }
  }
  if (isTurnOrHandoff && policy.preferProblemsWhenApiErrorPresent) {
    return report.apiErrorStatus === undefined ? stderr : problems;
  }
  return `${stderr}\n${problems}`;
}

function reportedClass(report: HarnessReport): FailureClass | undefined {
  const byText = FAILURE_RULES.find(({ pattern, failureClass }) =>
    pattern.test(textNaming(failureClass, report)),
  )?.failureClass;
  if (byText === "credit-stop" && report.apiErrorStatus !== 403) {
    return byText;
  }
  if (report.apiErrorStatus !== undefined) {
    return CLASS_BY_API_STATUS.get(report.apiErrorStatus);
  }
  return report.limitRejected ? "rate-limit" : byText;
}

function reportedRule(report: HarnessReport): ClassificationRule | undefined {
  const reported = reportedClass(report);
  const hasStructuredSignal = report.apiErrorStatus !== undefined || Boolean(report.limitRejected);
  if (
    report.outputCut &&
    !hasStructuredSignal &&
    reported !== undefined &&
    DOWN_FAILURE_CLASSES.has(reported)
  ) {
    return undefined;
  }
  return FAILURE_RULES.find(({ failureClass }) => failureClass === reported);
}

function classifyExitCodeFallback(exitCode: number): ClassifiedExecutionFailure {
  if (exitCode === 124) {
    return Object.freeze({
      failureClass: "timeout",
      stopReason: "timeout",
      retryable: true,
      summary: "Process exited with timeout code 124",
    });
  }
  if (exitCode === 130 || exitCode === 143) {
    return Object.freeze({
      failureClass: "other",
      stopReason: "cancelled",
      retryable: false,
      summary: `Process cancelled with signal exit code ${exitCode}`,
    });
  }
  return Object.freeze({
    failureClass: exitCode === 0 ? "no-outcome" : "shell-failed",
    stopReason: exitCode === 0 ? "schema-invalid" : "tool-error",
    retryable: false,
    summary:
      exitCode === 0
        ? "Harness exited cleanly without producing a valid outcome"
        : `Harness exited with status ${exitCode}`,
  });
}

function classifyFromRule(
  rule: ClassificationRule,
  apiErrorStatus: number | undefined,
): ClassifiedExecutionFailure {
  const handoffReason =
    rule.failureClass === "auth" && apiErrorStatus === 403
      ? undefined
      : handoffReasonForFailureClass(rule.failureClass);
  return Object.freeze({
    failureClass: rule.failureClass,
    stopReason: rule.stopReason,
    ...(handoffReason === undefined ? {} : { handoffReason }),
    retryable: rule.retryable,
    summary: rule.summary,
  });
}

export function classifyExecutionFailure(
  params: HarnessReport & {
    readonly exitCode: number;
    readonly timedOut?: boolean | undefined;
    readonly explicitFailureClass?: FailureClass | undefined;
    readonly explicitStopReason?: StopReason | undefined;
  },
): ClassifiedExecutionFailure {
  if (params.explicitFailureClass !== undefined) {
    const handoffReason = handoffReasonForFailureClass(params.explicitFailureClass);
    return Object.freeze({
      failureClass: params.explicitFailureClass,
      stopReason: params.explicitStopReason ?? "unknown-error",
      ...(handoffReason === undefined ? {} : { handoffReason }),
      retryable:
        params.explicitFailureClass === "rate-limit" ||
        params.explicitFailureClass === "overloaded" ||
        params.explicitFailureClass === "timeout",
      summary: `Execution failed with ${params.explicitFailureClass}`,
    });
  }
  if (params.timedOut) {
    return Object.freeze({
      failureClass: "timeout",
      stopReason: "timeout",
      retryable: true,
      summary: "Harness process timed out",
    });
  }
  const rule = reportedRule(params);
  return rule === undefined
    ? classifyExitCodeFallback(params.exitCode)
    : classifyFromRule(rule, params.apiErrorStatus);
}

export function classifyStreamError(message: string, exitCode = 1): ClassifiedExecutionFailure {
  return classifyExecutionFailure({ exitCode, stderr: message });
}
