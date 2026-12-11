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

function resolveFieldEntry(status, optionName, ErrorCtor) {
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
      if (NUMERIC_ID.test(id) && name === optionName) {
        optionId = id;
        break;
      }
    }
  }
  if (!fieldId || !optionId) {
    console.log(
      `check-trusted-trigger: app-field-config missing valid field-id or option "${optionName}"`,
    );
    throw new ErrorCtor("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

function unquoteYamlKey(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlFieldConfig(text, appFieldName, ErrorCtor) {
  const targets = new Set([appFieldName.name]);
  if (appFieldName.name === "Work status") targets.add("issue-status");
  const lines = text.split(/\r?\n/);
  let sectionIndent = -1;
  let inOptions = false;
  let optionsIndent = -1;
  let fieldId = null;
  let optionId = null;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "");
    if (line.trim() === "") continue;
    const indent = line.search(/\S/);
    if (sectionIndent === -1) {
      const hdr = /^(\s*)(.+?):\s*$/.exec(line);
      if (hdr && targets.has(unquoteYamlKey(hdr[2]))) {
        sectionIndent = hdr[1].length;
      }
      continue;
    }
    if (indent <= sectionIndent) break;
    const fid = /^\s*field-id:\s*"?([1-9][0-9]{0,14})"?\s*$/.exec(line);
    if (fid && (!inOptions || indent <= optionsIndent)) {
      fieldId = fid[1];
      inOptions = false;
      continue;
    }
    if (
      /^\s*options:\s*$/.test(line) &&
      (!inOptions || indent <= optionsIndent)
    ) {
      inOptions = true;
      optionsIndent = indent;
      continue;
    }
    if (inOptions && indent <= optionsIndent) {
      inOptions = false;
      continue;
    }
    if (inOptions) {
      const opt = /^\s*"?([1-9][0-9]{0,14})"?\s*:\s*(.+?)\s*$/.exec(line);
      if (opt && unquoteYamlKey(opt[2]) === appFieldName.option) {
        optionId = opt[1];
      }
    }
  }
  if (!fieldId || !optionId) {
    console.log(
      `check-trusted-trigger: YAML app-field-config missing section "${appFieldName.name}" or option "${appFieldName.option}"`,
    );
    throw new ErrorCtor("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

export function resolveAppFieldFromConfig(
  configPath,
  appFieldName,
  ErrorCtor = Stop,
) {
  if (!configPath || !appFieldName?.name || !appFieldName?.option) {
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
    const status =
      doc?.issueFields?.[appFieldName.name] ??
      doc?.fields?.[appFieldName.name] ??
      (appFieldName.name === "Work status" ? doc?.issueStatus : null);
    return resolveFieldEntry(status, appFieldName.option, ErrorCtor);
  }
  return parseYamlFieldConfig(text, appFieldName, ErrorCtor);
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
