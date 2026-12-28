// @ts-check

import { CI_WORKFLOWS_REPOSITORY, FIRST_PARTY_WORKFLOW_REFS } from "#automation-core/code-hosting";

import { SHARED_VERIFY } from "./pass-file.mjs";

/** @import { CheckReader, ReviewCheck } from "./types.ts" */
/** @import { matchesReferencedWorkflow } from "./pass-file.mjs" */

const DEFAULT_PRIMARY_VERIFY_TRIGGER_CHECK = "Verify Trigger / Verify Trigger";

const DEFAULT_VERIFY_TRIGGER_CHECK_NAMES = Object.freeze([
  DEFAULT_PRIMARY_VERIFY_TRIGGER_CHECK,
  "Resolve Review Trigger / Resolve Dispatch Review",
]);

export const DEFAULT_REFERENCED_VERIFY_WORKFLOWS = Object.freeze([
  SHARED_VERIFY,
  `${CI_WORKFLOWS_REPOSITORY}/.github/workflows/pr-review-resolve-trigger.yml@${FIRST_PARTY_WORKFLOW_REFS.branch}`,
]);

/**
 * @param {unknown} value
 * @param {readonly string[]} fallback
 * @param {string} label
 * @returns {string[]}
 */
function parseStringOrList(value, fallback, label) {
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
 * @param {Parameters<typeof matchesReferencedWorkflow>[0]} run
 * @param {{ referencedVerifyWorkflows?: readonly string[]; referencedVerifyWorkflow?: string }} options
 * @param {typeof matchesReferencedWorkflow} matchesRef
 * @returns {boolean}
 */
export function matchesVerifyWorkflow(run, options, matchesRef) {
  const refs =
    Array.isArray(options.referencedVerifyWorkflows) && options.referencedVerifyWorkflows.length > 0
      ? options.referencedVerifyWorkflows
      : options.referencedVerifyWorkflow
        ? [options.referencedVerifyWorkflow]
        : [];
  return refs.length === 0 || refs.some((ref) => matchesRef(run, ref));
}

/**
 * @param {CheckReader} readCheck
 * @param {{ verifyTriggerCheckNames?: readonly string[]; verifyTriggerCheckName?: string }} options
 * @returns {ReviewCheck | null}
 */
export function readVerifyTriggerCheck(readCheck, options) {
  const names =
    Array.isArray(options.verifyTriggerCheckNames) && options.verifyTriggerCheckNames.length > 0
      ? options.verifyTriggerCheckNames
      : options.verifyTriggerCheckName
        ? [options.verifyTriggerCheckName]
        : [];
  /** @type {ReviewCheck | null} */
  let fallback = null;
  for (const name of names) {
    const check = readCheck(name);
    if (check?.status === "completed" && check?.conclusion === "success") return check;
    fallback ??= check;
  }
  return fallback;
}
