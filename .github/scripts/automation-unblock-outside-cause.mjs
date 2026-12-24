const OUTSIDE_CAUSES = new Map([
  ["red-main", "the base branch fails the same check"],
  ["network-or-runner", "a network or runner fault"],
  ["token-refused", "a refused token"],
  ["usage-limit", "a usage limit"],
  ["unfinished-review", "a review that has not finished"],
]);

const CAUSE_BY_FAILURE_CLASS = new Map([
  ["rate-limit", "usage-limit"],
  ["credit-stop", "usage-limit"],
  ["auth", "token-refused"],
  ["no-credential", "token-refused"],
  ["overloaded", "network-or-runner"],
]);

const HARNESS_WITH_OWN_LIMIT_REPORT = "claude-code";

export function agentOutsideCause(result, { targetMode, agentOutcome, hasPatch }) {
  const cause = String(result.outside_cause ?? "");
  return targetMode === "fix-checks" &&
    agentOutcome === "success" &&
    !hasPatch &&
    OUTSIDE_CAUSES.has(cause)
    ? cause
    : "";
}

export function runOutsideCause({ targetMode, agentFailed, harness, failureClass, mintOutcome }) {
  if (targetMode !== "fix-checks") return "";
  if (!agentFailed) return mintOutcome === "failure" ? "token-refused" : "";
  return harness === HARNESS_WITH_OWN_LIMIT_REPORT
    ? (CAUSE_BY_FAILURE_CLASS.get(failureClass) ?? "")
    : "";
}

export function describeOutsideCause(cause, summary) {
  return `No hold label was added, because the cause is outside this pull request: ${OUTSIDE_CAUSES.get(cause)}. ${summary}`;
}
