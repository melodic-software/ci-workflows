"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { escapeData, escapeProperty } = require("./workflow-commands.cjs");
const { parseWorkflowDocument } = require("./workflow-yaml.cjs");

const RULE = "runner-roles";
const WORKFLOWS_DIRECTORY = ".github/workflows";
const FALLBACK = "ubuntu-24.04";
const SMALL_MACHINE_MINUTES = 15;
/**
 * The runner roles and what a job on each may do. `RunnerRoles.cs` in
 * github-iac maps a role to its machine; no workflow names one.
 */
const ROLES = new Map([
  ["LIGHT", { small: true }],
  ["BUILD", { containers: true }],
  ["AGENT", { modelSecrets: true }],
  ["HOSTED_LIGHT", { small: true, credentials: true }],
  ["HOSTED_BUILD", { containers: true, credentials: true }],
]);
const ROLE_NAMES = [...ROLES.keys()];
/** A job whose caller picks the role must be safe on every one of them. */
const CALLER_CHOICE = {
  label: "a role its caller chooses",
  traits: { small: true },
};
const PLATFORM_LABELS = new Set([
  "ubuntu-24.04-arm",
  "windows-2025",
  "macos-26",
]);
/** Accepted until every repository names roles; `strict` refuses them. */
const TRANSITION_TEXTS = new Set([
  "ubuntu-24.04",
  "ubuntu-slim",
  `\${{ inputs.runner }}`,
  `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
  `\${{ vars.PRIVATE_CI_CONTROL_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
  `\${{ vars.PRIVATE_CI_REVIEW_RUNNER || 'melodic-review-ubuntu-24.04-x64' }}`,
]);
const RETIRED_INPUTS = ["runner", "agent-runner", "control-runner"];
const MODEL_SECRETS = new Set([
  "AGENT_CREDENTIAL",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CUSTOM_AGENT_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
]);
const MOVABLE_WRITES = new Set(["issues", "pull-requests"]);
const NAMED_ROLE = /^\$\{\{ vars\.RUNNER_ROLE_([A-Z_]+) \|\| '([^']+)' \}\}$/u;
const CHOSEN_ROLE =
  /^\$\{\{ vars\[format\('RUNNER_ROLE_\{0\}', inputs\.runner-role\)\] \|\| '([^']+)' \}\}$/u;
const GITHUB_UBUNTU_LABEL = /^ubuntu-(?:slim|\d+\.\d+)$/u;
const SHARED_WORKFLOW = /^(?:melodic-software\/ci-workflows\/|\$\/|\.\/)/iu;
const MATRIX_LABEL = /^\$\{\{ matrix\.([\w-]+) \}\}$/u;
/** A quoted `}}` does not end an expression, so literals match as one unit. */
const EXPRESSION = /\$\{\{(?:'[^']*'|[^'])*?\}\}/gu;
const STRING_LITERAL = /'[^']*'/gu;
const SECRETS_CONTEXT = /(?<![\w.-])secrets\b(?:\.([A-Za-z_][\w-]*))?/giu;

const isMap = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Every value a literal matrix gives `key`. */
function matrixValues(job, key) {
  const matrix = isMap(job.strategy?.matrix) ? job.strategy.matrix : {};
  const include = Array.isArray(matrix.include) ? matrix.include : [];
  return [
    ...(Array.isArray(matrix[key]) ? matrix[key] : []),
    ...include.filter(isMap).map((entry) => entry[key]),
  ].filter((value) => value !== undefined);
}

/** Whether `runs-on` needs no role: a public platform check, or old text. */
function isAcceptedLabel(job, text, { isPublic, strict }) {
  const matrixKey = MATRIX_LABEL.exec(text)?.[1];
  const labels = matrixKey ? matrixValues(job, matrixKey) : [text];
  const accepted = (label) =>
    (isPublic && PLATFORM_LABELS.has(label)) ||
    (isPublic && matrixKey !== undefined && label === FALLBACK) ||
    (!strict && TRANSITION_TEXTS.has(label));
  return labels.length > 0 && labels.every(accepted);
}

/** The role `runs-on` names, null when it needs none, or a `problem`. */
function readRole(job, context) {
  const text = typeof job["runs-on"] === "string" ? job["runs-on"] : "";
  const named = NAMED_ROLE.exec(text);
  const chosen = CHOSEN_ROLE.exec(text);
  const fallback = named?.[2] ?? chosen?.[1];
  if (fallback !== undefined && fallback !== FALLBACK)
    return {
      problem: `falls back to '${fallback}'; every fallback is '${FALLBACK}'`,
    };
  if (chosen) return { role: CALLER_CHOICE };
  if (named) {
    const [, label] = named;
    const traits = ROLES.get(label);
    return traits
      ? { role: { label, traits } }
      : {
          problem: `names unknown runner role '${label}'; use one of ${ROLE_NAMES.join(", ")}`,
        };
  }
  if (isAcceptedLabel(job, text, context)) return { role: null };
  return {
    problem: `has runs-on ${JSON.stringify(job["runs-on"])}, which names no runner role; write \${{ vars.RUNNER_ROLE_<ROLE> || '${FALLBACK}' }}`,
  };
}

function refusedPermissions(permissions) {
  if (!isMap(permissions))
    return [
      typeof permissions === "string"
        ? `permissions: ${permissions}`
        : "undeclared permissions",
    ];
  return Object.entries(permissions)
    .filter(
      ([scope, access]) => access === "write" && !MOVABLE_WRITES.has(scope),
    )
    .map(([scope]) => `${scope}: write`);
}

/** Every string value under `node`, with its line breaks as they are. */
function strings(node) {
  if (typeof node === "string") return [node];
  return node !== null && typeof node === "object"
    ? Object.values(node).flatMap(strings)
    : [];
}

function refusedSecrets(node, modelSecrets) {
  const refused = [];
  const expressions = strings(node).flatMap((text) => [
    ...text.matchAll(EXPRESSION),
  ]);
  for (const [expression] of expressions) {
    const code = expression.replace(STRING_LITERAL, "''");
    for (const [, name] of code.matchAll(SECRETS_CONTEXT)) {
      const secret = name?.toUpperCase();
      if (secret === undefined)
        refused.push("the secrets context in a form other than secrets.NAME");
      else if (
        secret !== "GITHUB_TOKEN" &&
        !(modelSecrets && MODEL_SECRETS.has(secret))
      )
        refused.push(`secret ${secret}`);
    }
  }
  return [...new Set(refused)];
}

/** What the job holds that a machine outside GitHub must never receive. */
function heldCredentials(workflow, job, { modelSecrets = false }) {
  return [
    ...refusedPermissions(job.permissions ?? workflow.permissions),
    ...(job.environment !== undefined && !modelSecrets
      ? ["a deployment environment"]
      : []),
    ...refusedSecrets([workflow.env, job], modelSecrets),
  ];
}

function roleProblems(workflow, job, { label, traits }) {
  const problems = [];
  const held = traits.credentials ? [] : heldCredentials(workflow, job, traits);
  if (held.length > 0)
    problems.push(
      `holds ${held.join(", ")} on ${label}, which may leave GitHub; use HOSTED_LIGHT or HOSTED_BUILD`,
    );
  if (!traits.containers && (job.container ?? job.services) !== undefined)
    problems.push(
      `runs a container on ${label}; only BUILD and HOSTED_BUILD run containers`,
    );
  const minutes = job["timeout-minutes"];
  if (
    traits.small &&
    !(typeof minutes === "number" && minutes <= SMALL_MACHINE_MINUTES)
  )
    problems.push(
      `needs timeout-minutes of ${SMALL_MACHINE_MINUTES} or less on ${label}, because the small machine stops a job then`,
    );
  return problems;
}

function callProblems(job, { strict }) {
  const passed = isMap(job.with) ? job.with : {};
  const role = passed["runner-role"];
  const retired =
    strict && SHARED_WORKFLOW.test(job.uses)
      ? RETIRED_INPUTS.filter((name) => Object.hasOwn(passed, name))
      : [];
  return [
    ...(role === undefined || ROLES.has(role)
      ? []
      : [
          `passes unknown runner role '${role}'; use one of ${ROLE_NAMES.join(", ")}`,
        ]),
    ...retired.map(
      (name) =>
        `passes '${name}'; the shared job names its own role, so delete that line`,
    ),
  ];
}

function jobProblems(workflow, job, context) {
  if (typeof job.uses === "string") return callProblems(job, context);
  const { problem, role } = readRole(job, context);
  if (problem) return [problem];
  return role === null ? [] : roleProblems(workflow, job, role);
}

/** Problems with the role variables a repository that is not public receives. */
function variableProblems(variables) {
  return [...ROLES].flatMap(([role, { credentials }]) => {
    const name = `RUNNER_ROLE_${role}`;
    const machine = variables[name];
    if (!machine)
      return [
        `The variable ${name} is missing, so its jobs run on ${FALLBACK}; deploy it from github-iac.`,
      ];
    return credentials && !GITHUB_UBUNTU_LABEL.test(machine)
      ? [
          `The variable ${name} holds '${machine}', which is not a GitHub-hosted Ubuntu label; ${role} jobs hold credentials and never leave GitHub.`,
        ]
      : [];
  });
}

function jobLine(source, jobId) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^jobs:/u.test(line));
  const index = lines.findIndex(
    (line, i) => i > start && line.trimEnd() === `  ${jobId}:`,
  );
  return index < 0 ? undefined : index + 1;
}

function workflowFindings(root, file, context) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  let workflow;
  try {
    workflow = parseWorkflowDocument(source);
  } catch (error) {
    return [{ file, message: `Could not be parsed: ${error.message}` }];
  }
  return Object.entries(workflow?.jobs ?? {}).flatMap(([jobId, job]) =>
    jobProblems(workflow, job, context).map((problem) => ({
      file,
      line: jobLine(source, jobId),
      message: `Job '${jobId}' ${problem}.`,
    })),
  );
}

/**
 * Check the runner role of every job under `<root>/.github/workflows`, and the
 * role variables of a repository that is not public.
 */
function checkRunnerRoles({ root, isPublic, variables = {}, strict = false }) {
  const directory = path.join(root, WORKFLOWS_DIRECTORY);
  const files = fs.existsSync(directory)
    ? fs
        .readdirSync(directory)
        .filter((name) => /\.ya?ml$/u.test(name))
        .sort()
    : [];
  const findings = [
    ...(isPublic ? [] : variableProblems(variables)).map((message) => ({
      message,
    })),
    ...files.flatMap((name) =>
      workflowFindings(root, `${WORKFLOWS_DIRECTORY}/${name}`, {
        isPublic,
        strict,
      }),
    ),
  ];
  return { findings, checkedWorkflows: files.length };
}

function annotation({ file, line, message }) {
  const location = [
    ...(file ? [`file=${escapeProperty(file)}`] : []),
    ...(line ? [`line=${line}`] : []),
    `title=${RULE}`,
  ].join(",");
  return `::error ${location}::${escapeData(message)}`;
}

function main(env = process.env, log = console.log) {
  const { findings, checkedWorkflows } = checkRunnerRoles({
    root: env.INPUT_ROOT || process.cwd(),
    isPublic: env.INPUT_VISIBILITY === "public",
    variables: JSON.parse(env.INPUT_VARIABLES?.trim() || "{}") ?? {},
  });
  for (const finding of findings) log(annotation(finding));
  log(
    `${RULE}: ${findings.length} finding(s) in ${checkedWorkflows} workflow(s).`,
  );
  return findings.length > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = Object.freeze({ checkRunnerRoles, main });
