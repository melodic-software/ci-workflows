// @ts-check
export const APPROVAL_ENVIRONMENT = "merge-approval";

/** @param {{ protection_rules?: { type: string, reviewers?: unknown[] }[] }} environment */
export const hasRequiredReviewer = ({ protection_rules: rules = [] }) =>
  rules.some(({ type, reviewers = [] }) => type === "required_reviewers" && reviewers.length > 0);
