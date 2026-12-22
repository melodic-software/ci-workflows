/**
 * Deterministic failure classification mapping what the harness reported and its exit status
 * into closed `FailureClass`, closed `StopReason`, and handoff decisions. For Claude, Codex and
 * Gemini, agent and tool text never names a class that hands off.
 */

import type {
  FailureClass,
  HarnessId,
  StopReason,
} from "#shared/kernel/index.ts";

export interface ClassifiedExecutionFailure {
  readonly failureClass: FailureClass;
  readonly stopReason: StopReason;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth" | undefined;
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
      /\b(?:credit balance is too low|insufficient[_ ]quota|out of credits|billing hard limit|payment required|exceeded your current quota)\b/iu,
    failureClass: "credit-stop",
    stopReason: "budget-exhausted",
    retryable: false,
    summary: "Provider credit balance or billing quota exhausted",
  },
  {
    pattern:
      /\b(?:invalid api key|unauthorized|authentication failed|oauth token expired|token has been revoked|401 unauthorized|403 forbidden|missing credential)\b/iu,
    failureClass: "auth",
    stopReason: "auth-failed",
    retryable: false,
    summary: "Provider authentication or OAuth credential failed",
  },
  {
    pattern:
      /\b(?:sandbox_unavailable|bwrap:|bubblewrap|permission denied.*namespace|userns)\b/iu,
    failureClass: "sandbox-unavailable",
    stopReason: "policy-blocked",
    retryable: false,
    summary: "Required execution sandbox could not be initialized",
  },
  {
    pattern:
      /\b(?:bypassPermissions|policy[-_ ]blocked|disallowed tool|blocked by policy)\b/iu,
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
    pattern:
      /\b(?:529 overloaded|overloaded_error|capacity exceeded|temporarily overloaded)\b/iu,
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
    pattern:
      /\b(?:schema validation failed|invalid structured output|did not match schema)\b/iu,
    failureClass: "schema-invalid",
    stopReason: "schema-invalid",
    retryable: false,
    summary: "Structured output failed JSON schema validation",
  },
  {
    pattern:
      /\b(?:command not found|enoent|npm err!.*install|missing binary)\b/iu,
    failureClass: "install-failed",
    stopReason: "tool-error",
    retryable: false,
    summary: "Harness CLI or tool dependency is missing or failed to install",
  },
]);

/** Maps closed `FailureClass` to optional handoff reason when human/provider intervention is needed. */
export function handoffReasonForFailureClass(
  failureClass: FailureClass | undefined,
): "credit-stop" | "limit-stop" | "auth" | undefined {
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
  [429, "rate-limit"],
  [529, "overloaded"],
]);

interface HarnessReport {
  readonly harness?: HarnessId | undefined;
  readonly stderr?: string | undefined;
  readonly harnessProblems?: readonly string[] | undefined;
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected?: boolean | undefined;
  readonly outputCut?: "stdout" | "stderr" | undefined;
}

/**
 * The text that can name a class. Codex and Gemini log tool errors to stderr, and Claude Code's
 * error list can repeat them, so those never name a turn cap or a class that hands off. Claude
 * Code reports a failed sign-in and its turn cap in fields of their own.
 */
function textNaming(failureClass: FailureClass, report: HarnessReport): string {
  const stderr = report.stderr ?? "";
  const problems = (report.harnessProblems ?? []).join("\n");
  if (
    failureClass === "max-turns" ||
    handoffReasonForFailureClass(failureClass) !== undefined
  ) {
    switch (report.harness) {
      case "codex-cli":
      case "gemini-cli":
        return problems;
      case "claude-code":
        if (failureClass === "auth" || failureClass === "max-turns") return "";
        return report.apiErrorStatus === undefined ? stderr : problems;
    }
  }
  return `${stderr}\n${problems}`;
}

function reportedClass(report: HarnessReport): FailureClass | undefined {
  const byText = FAILURE_RULES.find(({ pattern, failureClass }) =>
    pattern.test(textNaming(failureClass, report)),
  )?.failureClass;
  if (byText === "credit-stop") {
    return byText;
  }
  if (report.apiErrorStatus !== undefined) {
    return CLASS_BY_API_STATUS.get(report.apiErrorStatus);
  }
  return report.limitRejected ? "rate-limit" : byText;
}

function reportedRule(report: HarnessReport): ClassificationRule | undefined {
  const reported = reportedClass(report);
  if (
    report.outputCut &&
    (reported === "rate-limit" || reported === "credit-stop")
  ) {
    return undefined;
  }
  return FAILURE_RULES.find(({ failureClass }) => failureClass === reported);
}

/** Classifies CLI execution errors, timeouts, schema rejections, and stream errors cleanly. */
export function classifyExecutionFailure(
  params: HarnessReport & {
    readonly exitCode: number;
    readonly timedOut?: boolean | undefined;
    readonly explicitFailureClass?: FailureClass | undefined;
    readonly explicitStopReason?: StopReason | undefined;
  },
): ClassifiedExecutionFailure {
  if (params.explicitFailureClass !== undefined) {
    const handoffReason = handoffReasonForFailureClass(
      params.explicitFailureClass,
    );
    return Object.freeze({
      failureClass: params.explicitFailureClass,
      stopReason: params.explicitStopReason ?? "unknown-error",
      ...(handoffReason !== undefined ? { handoffReason } : {}),
      retryable:
        params.explicitFailureClass === "rate-limit" ||
        params.explicitFailureClass === "overloaded" ||
        params.explicitFailureClass === "timeout",
      summary: `Execution failed with ${params.explicitFailureClass}`,
    });
  }

  if (params.timedOut === true) {
    return Object.freeze({
      failureClass: "timeout",
      stopReason: "timeout",
      retryable: true,
      summary: "Harness process timed out",
    });
  }

  const rule = reportedRule(params);
  if (rule !== undefined) {
    const handoffReason = handoffReasonForFailureClass(rule.failureClass);
    return Object.freeze({
      failureClass: rule.failureClass,
      stopReason: rule.stopReason,
      ...(handoffReason !== undefined ? { handoffReason } : {}),
      retryable: rule.retryable,
      summary: rule.summary,
    });
  }

  if (params.exitCode === 124) {
    return Object.freeze({
      failureClass: "timeout",
      stopReason: "timeout",
      retryable: true,
      summary: "Process exited with timeout code 124",
    });
  }

  if (params.exitCode === 130 || params.exitCode === 143) {
    return Object.freeze({
      failureClass: "other",
      stopReason: "cancelled",
      retryable: false,
      summary: `Process cancelled with signal exit code ${params.exitCode}`,
    });
  }

  return Object.freeze({
    failureClass: params.exitCode === 0 ? "no-outcome" : "shell-failed",
    stopReason: params.exitCode === 0 ? "schema-invalid" : "tool-error",
    retryable: false,
    summary:
      params.exitCode === 0
        ? "Harness exited cleanly without producing a valid outcome"
        : `Harness exited with status ${params.exitCode}`,
  });
}

/** Alias helper classifying raw error messages into closed `FailureClass` tokens. */
export function classifyStreamError(
  message: string,
  exitCode = 1,
): ClassifiedExecutionFailure {
  return classifyExecutionFailure({ exitCode, stderr: message });
}
