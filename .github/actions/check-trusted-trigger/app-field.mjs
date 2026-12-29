// @ts-check
import { readFileSync } from "node:fs";

import { isFault } from "./github-client.mjs";
import { printLine } from "./print-line.mjs";
import { isPlainObject, Stop, splitTokens } from "./pull-checks.mjs";

/** @import { FieldConfig, FieldDocument, FieldName, FieldId } from "./types.ts" */
/** @import { GitHub, TriggerEvent } from "./types.ts" */

const NUMERIC_ID = /^[1-9][0-9]{0,14}$/;

const ISSUE_FIELDS_QUERY = `query($owner: String!, $name: String!) {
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

/** @param {unknown} appLabel */
export function parseAppLabels(appLabel) {
  return splitTokens(String(appLabel ?? ""));
}

/** @param {FieldConfig | null | undefined} status @param {string} optionName */
function resolveFieldEntry(status, optionName) {
  const rawFieldId = String(status?.["field-id"] ?? "");
  const fieldId = NUMERIC_ID.test(rawFieldId) ? rawFieldId : null;
  const options = isPlainObject(status?.options) ? status.options : {};
  const optionId = Object.keys(options).find(
    (id) => NUMERIC_ID.test(id) && options[id] === optionName,
  );
  if (!fieldId || !optionId) {
    printLine(
      "check-trusted-trigger: app-field-config missing valid field-id or configured option",
    );
    throw new Stop("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

/** @param {string} raw */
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

const YAML_SECTION = /^\s*(.+?):\s*$/;
const YAML_FIELD_ID = /^\s*field-id:\s*"?([1-9][0-9]{0,14})"?\s*$/;
const YAML_OPTIONS_KEY = /^\s*options:\s*$/;
const YAML_OPTION = /^\s*"?([1-9][0-9]{0,14})"?\s*:\s*(.+?)\s*$/;

/** @param {string} text @param {ReadonlySet<string>} names */
function readYamlSection(text, names) {
  const lines = text
    .split(/\r?\n/)
    .map((raw) => raw.replace(/#.*$/, ""))
    .filter((line) => line.trim() !== "")
    .map((line) => ({ line, indent: line.search(/\S/) }));
  const start = lines.findIndex(({ line }) => {
    const header = YAML_SECTION.exec(line);
    return header !== null && names.has(unquoteYamlKey(header[1] ?? ""));
  });
  const sectionIndent = lines[start]?.indent ?? 0;
  const body = start === -1 ? [] : lines.slice(start + 1);
  const end = body.findIndex(({ indent }) => indent <= sectionIndent);
  return end === -1 ? body : body.slice(0, end);
}

/** @param {string} line @param {string} optionName */
function matchYamlOption(line, optionName) {
  const [, id, name = ""] = YAML_OPTION.exec(line) ?? [];
  return unquoteYamlKey(name) === optionName ? id : undefined;
}

/** @param {string} text @param {FieldName} appFieldName */
function parseYamlFieldConfig(text, appFieldName) {
  const names = new Set([appFieldName.name]);
  if (appFieldName.name === "Work status") names.add("issue-status");
  /** @type {number | null} */
  let optionsIndent = null;
  /** @type {string | undefined} */
  let fieldId;
  /** @type {string | undefined} */
  let optionId;
  for (const { line, indent } of readYamlSection(text, names)) {
    if (optionsIndent !== null && indent > optionsIndent) {
      optionId = matchYamlOption(line, appFieldName.option) ?? optionId;
    } else {
      optionsIndent = YAML_OPTIONS_KEY.test(line) ? indent : null;
      fieldId = YAML_FIELD_ID.exec(line)?.[1] ?? fieldId;
    }
  }
  if (!fieldId || !optionId) {
    printLine("check-trusted-trigger: YAML app-field-config missing configured section or option");
    throw new Stop("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

/** @param {string} configPath @param {FieldName} appFieldName */
export function resolveAppFieldFromConfig(configPath, appFieldName) {
  if (!configPath || !appFieldName?.name || !appFieldName?.option) {
    throw new Stop("list-unreadable");
  }
  let text;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    throw new Stop("list-unreadable");
  }
  if (configPath.endsWith(".json")) {
    /** @type {FieldDocument | null} */
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new Stop("list-unreadable");
    }
    const status =
      doc?.issueFields?.[appFieldName.name] ??
      doc?.fields?.[appFieldName.name] ??
      (appFieldName.name === "Work status" ? doc?.issueStatus : null);
    return resolveFieldEntry(status, appFieldName.option);
  }
  return parseYamlFieldConfig(text, appFieldName);
}

/** @param {GitHub} github @param {string} repository @param {FieldName} appFieldName */
export async function resolveAppFieldFromGraphQL(github, repository, appFieldName) {
  const [owner, name] = repository.split("/");
  if (!owner || !name) {
    throw new Stop("list-unreadable");
  }
  let answer;
  try {
    answer = await github("POST", "/graphql", {
      query: ISSUE_FIELDS_QUERY,
      variables: { owner, name },
    });
  } catch (error) {
    throw new Stop("list-unreadable", isFault(error));
  }
  const nodes = answer?.data?.repository?.issueFields?.nodes;
  if (!Array.isArray(nodes)) {
    throw new Stop("list-unreadable");
  }
  const field = nodes.find(
    (node) => node?.__typename === "IssueFieldSingleSelect" && node.name === appFieldName.name,
  );
  const option = Array.isArray(field?.options)
    ? field.options.find((opt) => opt?.name === appFieldName.option)
    : null;
  const fieldId = String(field?.fullDatabaseId ?? "");
  const optionId = String(option?.fullDatabaseId ?? "");
  if (!NUMERIC_ID.test(fieldId) || !NUMERIC_ID.test(optionId)) {
    throw new Stop("list-unreadable");
  }
  return { id: fieldId, option: optionId };
}

/** @param {TriggerEvent} event @param {string} appLabel @param {FieldId | null} appField */
export function appTrigger(event, appLabel, appField) {
  const labels = parseAppLabels(appLabel);
  if (labels.length > 0 && event.action === "labeled" && labels.includes(event.label?.name ?? "")) {
    return event.label?.name;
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
