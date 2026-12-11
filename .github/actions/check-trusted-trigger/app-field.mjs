import { readFileSync } from "node:fs";

import { isFault } from "./github-client.mjs";
import { Stop } from "./pull-checks.mjs";

const NUMERIC_ID = /^[1-9][0-9]{0,14}$/;

export const ISSUE_FIELDS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issueFields(first: 50) {
      nodes {
        __typename
        ... on IssueFieldSingleSelect {
          fullDatabaseId
          name
          options {
            fullDatabaseId
            name
          }
        }
      }
    }
  }
}`;

export function parseAppLabels(appLabel) {
  return String(appLabel ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveAppFieldFromConfig(
  configPath,
  appFieldName,
  ErrorCtor = Stop,
) {
  if (!configPath || appFieldName.name !== "Work status") {
    throw new ErrorCtor("list-unreadable");
  }
  let text;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    throw new ErrorCtor("list-unreadable");
  }
  if (configPath.endsWith(".json")) {
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new ErrorCtor("list-unreadable");
    }
    const status = doc?.issueStatus;
    const rawFieldId = String(status?.["field-id"] ?? "");
    const fieldId = NUMERIC_ID.test(rawFieldId) ? rawFieldId : null;
    const options =
      status?.options &&
      typeof status.options === "object" &&
      !Array.isArray(status.options)
        ? status.options
        : null;
    let optionId = null;
    if (options) {
      for (const [id, name] of Object.entries(options)) {
        if (NUMERIC_ID.test(id) && name === appFieldName.option) {
          optionId = id;
          break;
        }
      }
    }
    if (!fieldId || !optionId) throw new ErrorCtor("list-unreadable");
    return { id: fieldId, option: optionId };
  }
  const lines = text.split(/\r?\n/);
  let inIssueStatus = false;
  let inOptions = false;
  let fieldId = null;
  let optionId = null;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "");
    if (!inIssueStatus) {
      if (/^ {2}issue-status:\s*$/.test(line)) inIssueStatus = true;
      continue;
    }
    if (/^\S|^ {2}\S/.test(line)) break;
    const fid = /^ {4}field-id:\s*"?([1-9][0-9]{0,14})"?\s*$/.exec(line);
    if (fid) {
      fieldId = fid[1];
      inOptions = false;
      continue;
    }
    if (/^ {4}options:\s*$/.test(line)) {
      inOptions = true;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      inOptions = false;
      continue;
    }
    if (inOptions) {
      const opt = /^ {6}"?([1-9][0-9]{0,14})"?\s*:\s*([A-Za-z0-9_-]+)\s*$/.exec(
        line,
      );
      if (opt && opt[2] === appFieldName.option) optionId = opt[1];
    }
  }
  if (!fieldId || !optionId) throw new ErrorCtor("list-unreadable");
  return { id: fieldId, option: optionId };
}

export async function resolveAppFieldFromGraphQL(
  github,
  repository,
  appFieldName,
  ErrorCtor = Stop,
) {
  const [owner, name] = repository.split("/");
  if (!owner || !name) {
    throw new ErrorCtor("list-unreadable");
  }
  let answer;
  try {
    answer = await github("POST", "/graphql", {
      query: ISSUE_FIELDS_QUERY,
      variables: { owner, name },
    });
  } catch (error) {
    throw new ErrorCtor("list-unreadable", isFault(error));
  }
  const nodes = answer?.data?.repository?.issueFields?.nodes;
  if (!Array.isArray(nodes)) {
    throw new ErrorCtor("list-unreadable");
  }
  const field = nodes.find(
    (node) =>
      node?.__typename === "IssueFieldSingleSelect" &&
      node.name === appFieldName.name,
  );
  const option = Array.isArray(field?.options)
    ? field.options.find((opt) => opt?.name === appFieldName.option)
    : null;
  const fieldId = String(field?.fullDatabaseId ?? "");
  const optionId = String(option?.fullDatabaseId ?? "");
  if (!NUMERIC_ID.test(fieldId) || !NUMERIC_ID.test(optionId)) {
    throw new ErrorCtor("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

export function appTrigger(event, appLabel, appField) {
  const labels = parseAppLabels(appLabel);
  if (
    labels.length > 0 &&
    event.action === "labeled" &&
    labels.includes(event.label?.name)
  ) {
    return event.label.name;
  }
  if (
    appField !== null &&
    event.action === "field_added" &&
    String(event.issue_field?.id ?? "") === appField.id &&
    String(event.issue_field_value?.option?.id ?? "") === appField.option
  ) {
    return `field ${appField.id} option ${appField.option}`;
  }
  return null;
}
