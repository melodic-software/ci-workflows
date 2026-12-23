/** Causes outside the pull request, and how the unblock comment names them. */
const OUTSIDE_CAUSES = new Map([
  ["red-main", "the base branch fails the same check"],
  ["network-or-runner", "a network or runner fault"],
  ["token-refused", "a refused token"],
  ["usage-limit", "a usage limit"],
  ["unfinished-review", "a review that has not finished"],
]);

/** Other classes keep the hold: a timeout, a crash or a missing tool can come from the pull request. */
const CAUSE_BY_FAILURE_CLASS = new Map([
  ["rate-limit", "usage-limit"],
  ["credit-stop", "usage-limit"],
  ["auth", "token-refused"],
  ["no-credential", "token-refused"],
  ["overloaded", "network-or-runner"],
]);

/** The harness whose tool errors the failure classifier keeps out of the classes above. */
const HARNESS_WITH_OWN_LIMIT_REPORT = "claude-code";

/**
 * The outside cause an agent reported. Untrusted text can steer the agent, so
 * its claim counts only while a check is failing, from a run that succeeded and
 * exported no edit. A failed run never exports its edits.
 */
export function agentOutsideCause(
  result,
  { targetMode, agentOutcome, hasPatch },
) {
  const cause = String(result.outside_cause ?? "");
  return targetMode === "fix-checks" &&
    agentOutcome === "success" &&
    !hasPatch &&
    OUTSIDE_CAUSES.has(cause)
    ? cause
    : "";
}

/**
 * The outside cause that stopped the run itself, read from its own outcome. It
 * counts only while a check is failing. That check need not be a required one,
 * so what blocks a merge is the required checks and the merge step's own rules.
 */
export function runOutsideCause({
  targetMode,
  agentFailed,
  harness,
  failureClass,
  mintOutcome,
}) {
  if (targetMode !== "fix-checks") return "";
  if (!agentFailed) return mintOutcome === "failure" ? "token-refused" : "";
  return harness === HARNESS_WITH_OWN_LIMIT_REPORT
    ? (CAUSE_BY_FAILURE_CLASS.get(failureClass) ?? "")
    : "";
}

export function describeOutsideCause(cause, summary) {
  return `No hold label was added, because the cause is outside this pull request: ${OUTSIDE_CAUSES.get(cause)}. ${summary}`;
}
