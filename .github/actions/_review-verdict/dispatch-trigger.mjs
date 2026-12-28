// @ts-check

const DEFAULT_PRIMARY_VERIFY_TRIGGER_CHECK = "Verify Trigger / Verify Trigger";

export const DEFAULT_VERIFY_TRIGGER_CHECK_NAMES = Object.freeze([
  DEFAULT_PRIMARY_VERIFY_TRIGGER_CHECK,
  "Resolve Review Trigger / Resolve Dispatch Review",
]);

export const DEFAULT_REFERENCED_VERIFY_WORKFLOWS = Object.freeze([
  "melodic-software/ci-workflows/.github/workflows/verify-trigger.yml@main",
  "melodic-software/ci-workflows/.github/workflows/pr-review-resolve-trigger.yml@main",
]);

/**
 * @param {unknown} value
 * @param {readonly string[]} fallback
 * @param {string} label
 * @returns {string[]}
 */
export function parseStringOrList(value, fallback, label) {
  if (value === undefined || value === null || value === "") return [...fallback];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "")) {
    return [...value];
  }
  throw new Error(`require-review-verdict: ${label} must be a string or non-empty string array`);
}

/**
 * @param {Record<string, unknown>} parsed
 * @returns {{
 *   referencedVerifyWorkflow: string;
 *   referencedVerifyWorkflows: string[];
 *   verifyTriggerCheckName: string;
 *   verifyTriggerCheckNames: string[];
 * }}
 */
export function parseDispatchTriggerOptions(parsed) {
  const verifyWorkflows = parseStringOrList(
    parsed["referenced-verify-workflow"],
    [],
    "referenced-verify-workflow",
  );
  const triggerChecks = parseStringOrList(
    parsed["verify-trigger-check-name"],
    DEFAULT_VERIFY_TRIGGER_CHECK_NAMES,
    "verify-trigger-check-name",
  );
  return {
    referencedVerifyWorkflow: verifyWorkflows[0] ?? "",
    referencedVerifyWorkflows: verifyWorkflows,
    verifyTriggerCheckName: triggerChecks[0] ?? DEFAULT_PRIMARY_VERIFY_TRIGGER_CHECK,
    verifyTriggerCheckNames: triggerChecks,
  };
}

/**
 * @param {{ referenced_workflows?: Array<{ path?: string }> }} run
 * @param {string | readonly string[] | undefined} requiredRef
 * @returns {boolean}
 */
export function matchesReferencedWorkflow(run, requiredRef) {
  const allowed = Array.isArray(requiredRef)
    ? requiredRef.filter(Boolean)
    : requiredRef
      ? [requiredRef]
      : [];
  if (allowed.length === 0) return true;
  const refs = Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [];
  return refs.some((w) => typeof w.path === "string" && allowed.includes(w.path));
}

/**
 * @param {{ referenced_workflows?: Array<{ path?: string }> }} run
 * @param {{ referencedVerifyWorkflows?: readonly string[]; referencedVerifyWorkflow?: string }} options
 * @returns {boolean}
 */
export function matchesVerifyWorkflow(run, options) {
  return matchesReferencedWorkflow(
    run,
    options.referencedVerifyWorkflows ?? options.referencedVerifyWorkflow,
  );
}

/**
 * @template {{ status?: string; conclusion?: string }} TCheck
 * @param {(name: string) => TCheck | null} readCheck
 * @param {{ verifyTriggerCheckNames?: readonly string[]; verifyTriggerCheckName?: string }} options
 * @returns {TCheck | null}
 */
export function readVerifyTriggerCheck(readCheck, options) {
  const names =
    Array.isArray(options.verifyTriggerCheckNames) && options.verifyTriggerCheckNames.length > 0
      ? options.verifyTriggerCheckNames
      : options.verifyTriggerCheckName
        ? [options.verifyTriggerCheckName]
        : [];
  /** @type {TCheck | null} */
  let fallback = null;
  for (const name of names) {
    const check = readCheck(name);
    if (check?.status === "completed" && check?.conclusion === "success") return check;
    fallback ??= check;
  }
  return fallback;
}
