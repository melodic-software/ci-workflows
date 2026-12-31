import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import {
  FIELD_API_VERSION,
  HOLD_WORK_STATUS_OPTION,
  WORK_STATUS_FIELD_NAME,
} from "./work-status.mjs";

const ISSUE_WORK_STATUS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { id issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { id name } } } } } } issueFields(first: 50) { nodes { ... on IssueFieldSingleSelect { id fullDatabaseId name options { id name } } } } } }";

const UPDATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { updateIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

const CREATE_ISSUE_FIELD_MUTATION =
  "mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) { createIssueFieldValue(input: { issueId: $issueId, issueField: { fieldId: $fieldId, singleSelectOptionId: $optionId } }) { issueFieldValue { ... on IssueFieldSingleSelectValue { name } } } }";

function findByLowerName(items, selector, target) {
  return (items || []).find(
    (item) =>
      String(selector(item) || "")
        .trim()
        .toLowerCase() === target,
  );
}

async function transitionWorkStatus({
  github,
  context,
  core,
  issueNumber,
  targetOptionName = HOLD_WORK_STATUS_OPTION,
}) {
  const normalizedTarget = String(targetOptionName || "")
    .trim()
    .toLowerCase();
  const data = await github.graphql(ISSUE_WORK_STATUS_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: issueNumber,
  });
  const issueNode = data?.repository?.issue || null;
  const existingWorkStatusNode = findByLowerName(
    issueNode?.issueFieldValues?.nodes,
    (node) => node?.field?.name,
    WORK_STATUS_FIELD_NAME,
  );
  const currentValue = String(existingWorkStatusNode?.name || "")
    .trim()
    .toLowerCase();
  if (currentValue === normalizedTarget) {
    return { updated: false, reason: `already-${normalizedTarget}`, value: normalizedTarget };
  }
  const workStatusField = findByLowerName(
    data?.repository?.issueFields?.nodes,
    (f) => f?.name,
    WORK_STATUS_FIELD_NAME,
  );
  const targetOption = findByLowerName(workStatusField?.options, (o) => o?.name, normalizedTarget);
  if (!workStatusField || !targetOption) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${normalizedTarget}: repository issue field or option not found.`,
    );
    return { updated: false, reason: "field-or-option-missing", value: "" };
  }
  return writeWorkStatus({
    github,
    context,
    core,
    issueNumber,
    issueNode,
    workStatusField,
    targetOption,
    existingWorkStatusNode,
  });
}

async function writeWorkStatus({
  github,
  context,
  core,
  issueNumber,
  issueNode,
  workStatusField,
  targetOption,
  existingWorkStatusNode,
}) {
  const numericFieldId = Number(workStatusField.fullDatabaseId);
  const canRest =
    Number.isSafeInteger(numericFieldId) &&
    numericFieldId > 0 &&
    typeof github.request === "function";
  const issueId = issueNode?.id;
  const canGraphql = Boolean(issueId && workStatusField.id && targetOption.id);
  if (canRest) {
    try {
      await github.request("POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values", {
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: issueNumber,
        headers: { "X-GitHub-Api-Version": FIELD_API_VERSION },
        issue_field_values: [{ field_id: numericFieldId, value: targetOption.name }],
      });
      return { updated: true, mechanism: "rest", value: targetOption.name };
    } catch (restError) {
      if (!canGraphql) throw restError;
      core?.warning?.(
        `REST issue-field-values write failed for issue #${issueNumber} (${restError?.message || restError}); falling back to GraphQL mutation.`,
      );
    }
  }
  if (!canGraphql) {
    throw new Error(
      `Cannot update Work status on issue #${issueNumber}: missing GraphQL IDs and REST field_id.`,
    );
  }
  await github.graphql(
    existingWorkStatusNode ? UPDATE_ISSUE_FIELD_MUTATION : CREATE_ISSUE_FIELD_MUTATION,
    { issueId, fieldId: workStatusField.id, optionId: targetOption.id },
  );
  return {
    updated: true,
    mechanism: existingWorkStatusNode ? "graphql-update" : "graphql-create",
    value: targetOption.name,
  };
}

async function safeTransitionWorkStatus({ github, context, core, issueNumber, targetOptionName }) {
  try {
    return await transitionWorkStatus({ github, context, core, issueNumber, targetOptionName });
  } catch (error) {
    core?.warning?.(
      `Could not transition issue #${issueNumber} Work status to ${targetOptionName}: ${error?.message || error}`,
    );
    return { updated: false, reason: "transition-error", value: "" };
  }
}

export async function removeBuildLabel({ github, context, core, issueNumber }) {
  try {
    await github.rest.issues.removeLabel({
      ...context.repo,
      issue_number: issueNumber,
      name: RUN_IMPLEMENT_LABEL,
    });
    return "removed";
  } catch (error) {
    if (error?.status === 404) return "absent";
    core?.warning?.(
      `Could not remove the label ${RUN_IMPLEMENT_LABEL} from issue #${issueNumber}: ${error?.message || error}`,
    );
    return "failed";
  }
}

export async function parkIssue(options) {
  const buildLabel = await removeBuildLabel(options);
  return { ...(await safeTransitionWorkStatus(options)), buildLabel };
}
