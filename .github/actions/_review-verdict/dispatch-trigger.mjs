export const DEFAULT_VERIFY_TRIGGER_CHECK_NAMES = Object.freeze([
  "Verify Trigger / Verify Trigger",
  "Resolve Review Trigger / Resolve Dispatch Review",
]);

export const DEFAULT_REFERENCED_VERIFY_WORKFLOWS = Object.freeze([
  "melodic-software/ci-workflows/.github/workflows/verify-trigger.yml@main",
  "melodic-software/ci-workflows/.github/workflows/pr-review-resolve-trigger.yml@main",
]);

export function parseStringOrList(value, fallback, label) {
  if (value === undefined || value === null || value === "") return [...fallback];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "")) {
    return [...value];
  }
  throw new Error(`require-review-verdict: ${label} must be a string or non-empty string array`);
}

export function matchesReferencedWorkflow(run, requiredRef) {
  const allowed = Array.isArray(requiredRef)
    ? requiredRef.filter(Boolean)
    : requiredRef
      ? [requiredRef]
      : [];
  if (allowed.length === 0) return true;
  const refs = Array.isArray(run.referenced_workflows) ? run.referenced_workflows : [];
  return refs.some((w) => allowed.includes(w.path));
}

export function matchesVerifyWorkflow(run, options) {
  return matchesReferencedWorkflow(
    run,
    options.referencedVerifyWorkflows ?? options.referencedVerifyWorkflow,
  );
}

export function readVerifyTriggerCheck(readCheck, options) {
  const names =
    Array.isArray(options.verifyTriggerCheckNames) && options.verifyTriggerCheckNames.length > 0
      ? options.verifyTriggerCheckNames
      : [options.verifyTriggerCheckName];
  let fallback = null;
  for (const name of names) {
    const check = readCheck(name);
    if (check?.status === "completed" && check?.conclusion === "success") return check;
    fallback ??= check;
  }
  return fallback;
}
