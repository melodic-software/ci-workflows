"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { escapeData, escapeProperty } = require("./workflow-commands.cjs");
const { parseWorkflowDocument } = require("./workflow-yaml.cjs");

const RULE = "runner-roles";
const WORKFLOWS_DIRECTORY = ".github/workflows";
const LIGHT_FALLBACK = "ubuntu-slim";
const STANDARD_FALLBACK = "ubuntu-24.04";
const SMALL_MACHINE_MINUTES = 15;
const LIGHT_FALLBACKS = new Set([LIGHT_FALLBACK, STANDARD_FALLBACK]);
const STANDARD_FALLBACKS = new Set([STANDARD_FALLBACK]);
const ROLES = new Map([
  [
    "LIGHT",
    {
      fallback: LIGHT_FALLBACK,
      acceptedFallbacks: LIGHT_FALLBACKS,
      small: true,
    },
  ],
  [
    "BUILD",
    {
      fallback: STANDARD_FALLBACK,
      acceptedFallbacks: STANDARD_FALLBACKS,
      containers: true,
    },
  ],
  [
    "AGENT",
    {
      fallback: STANDARD_FALLBACK,
      acceptedFallbacks: STANDARD_FALLBACKS,
      modelSecrets: true,
    },
  ],
  [
    "HOSTED_LIGHT",
    {
      fallback: LIGHT_FALLBACK,
      acceptedFallbacks: LIGHT_FALLBACKS,
      small: true,
      credentials: true,
    },
  ],
  [
    "HOSTED_BUILD",
    {
      fallback: STANDARD_FALLBACK,
      acceptedFallbacks: STANDARD_FALLBACKS,
      containers: true,
      credentials: true,
    },
  ],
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
const CHOSEN_ROLE_EXPRESSION = `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (contains(inputs.runner-role, 'LIGHT') && '${LIGHT_FALLBACK}' || '${STANDARD_FALLBACK}') }}`;
const CHOSEN_ROLE_STATIC_FALLBACK =
  /^\$\{\{ vars\[format\('RUNNER_ROLE_\{0\}', inputs\.runner-role\)\] \|\| '([^']+)' \}\}$/u;
const CHOSEN_ROLE_PREFIX =
  /^\$\{\{ vars\[format\('RUNNER_ROLE_\{0\}', inputs\.runner-role\)\] \|\| /u;
const GITHUB_UBUNTU_LABEL = /^ubuntu-(?:slim|\d+\.\d+)$/u;
const SHARED_WORKFLOW = /^(?:melodic-software\/ci-workflows\/|\$\/|\.\/)/iu;
const MATRIX_LABEL = /^\$\{\{ matrix\.([\w-]+) \}\}$/u;
/** A quoted `}}` does not end an expression, so literals match as one unit. */
const EXPRESSION = /\$\{\{(?:'[^']*'|[^'])*?\}\}/gu;
const STRING_LITERAL = /'[^']*'/gu;
const SECRETS_CONTEXT = /(?<![\w.-])secrets\b(?:\.([A-Za-z_][\w-]*))?/giu;

const isMap = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const valuesNamed = (map, name) =>
  Object.keys(map)
    .filter((key) => key.toLowerCase() === name.toLowerCase())
    .map((key) => map[key]);

function matrixValues(job, key) {
  const matrix = job.strategy?.matrix;
  if (!isMap(matrix)) return [];
  const include = valuesNamed(matrix, "include").flat();
  const lists = valuesNamed(matrix, key);
  const isLiteral =
    include.every(isMap) &&
    lists.every(Array.isArray) &&
    [matrix, ...include].every((map) =>
      Object.keys(map).every((name) => !name.includes("${{")),
    );
  return isLiteral
    ? [...lists.flat(), ...include.flatMap((entry) => valuesNamed(entry, key))]
    : [];
}

/** Whether `runs-on` needs no role: a public repository's platform check. */
function isPlatformCheck(job, text, isPublic) {
  if (!isPublic) return false;
  const matrixKey = MATRIX_LABEL.exec(text)?.[1];
  const labels = matrixKey ? matrixValues(job, matrixKey) : [text];
  return (
    labels.some((label) => PLATFORM_LABELS.has(label)) &&
    labels.every(
      (label) => PLATFORM_LABELS.has(label) || label === STANDARD_FALLBACK,
    )
  );
}

/** The role `runs-on` names, null when it needs none, or a `problem`. */
function readRole(job, isPublic) {
  const text = typeof job["runs-on"] === "string" ? job["runs-on"] : "";
  if (text === CHOSEN_ROLE_EXPRESSION) return { role: CALLER_CHOICE };
  const chosenStatic = CHOSEN_ROLE_STATIC_FALLBACK.exec(text);
  if (chosenStatic)
    return {
      problem: `falls back to '${chosenStatic[1]}'; write ${CHOSEN_ROLE_EXPRESSION}`,
    };
  if (CHOSEN_ROLE_PREFIX.test(text))
    return {
      problem: `uses an unexpected fallback expression; write ${CHOSEN_ROLE_EXPRESSION}`,
    };
  const named = NAMED_ROLE.exec(text);
  if (named) {
    const [, label, fallback] = named;
    const traits = ROLES.get(label);
    if (!traits)
      return {
        problem: `names unknown runner role '${label}'; use one of ${ROLE_NAMES.join(", ")}`,
      };
    if (!traits.acceptedFallbacks.has(fallback))
      return {
        problem: `falls back to '${fallback}'; ${label} falls back to '${traits.fallback}'`,
      };
    return { role: { label, traits } };
  }
  if (isPlatformCheck(job, text, isPublic)) return { role: null };
  return {
    problem: `has runs-on ${JSON.stringify(job["runs-on"])}, which names no runner role; write \${{ vars.RUNNER_ROLE_<ROLE> || '${LIGHT_FALLBACK}' }} for LIGHT/HOSTED_LIGHT or '${STANDARD_FALLBACK}' for BUILD/AGENT/HOSTED_BUILD`,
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

function callProblems(job) {
  const passed = isMap(job.with) ? job.with : {};
  const [role] = valuesNamed(passed, "runner-role");
  const retired = SHARED_WORKFLOW.test(job.uses)
    ? RETIRED_INPUTS.filter((name) => valuesNamed(passed, name).length > 0)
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

function jobProblems(workflow, job, isPublic) {
  if (typeof job.uses === "string") return callProblems(job);
  const { problem, role } = readRole(job, isPublic);
  if (problem) return [problem];
  return role === null ? [] : roleProblems(workflow, job, role);
}

/** Problems with the role variables a repository that is not public receives. */
function variableProblems(variables) {
  return [...ROLES].flatMap(([role, { credentials, fallback }]) => {
    const name = `RUNNER_ROLE_${role}`;
    const machine = variables[name];
    if (!machine)
      return [
        `The variable ${name} is missing, so its jobs run on ${fallback}; deploy it from github-iac.`,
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

function workflowFindings(root, file, isPublic) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  let workflow;
  try {
    workflow = parseWorkflowDocument(source);
  } catch (error) {
    return [{ file, message: `Could not be parsed: ${error.message}` }];
  }
  return Object.entries(workflow?.jobs ?? {}).flatMap(([jobId, job]) =>
    jobProblems(workflow, job, isPublic).map((problem) => ({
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
function checkRunnerRoles({ root, isPublic, variables = {} }) {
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
      workflowFindings(root, `${WORKFLOWS_DIRECTORY}/${name}`, isPublic),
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

module.exports = Object.freeze({ ROLES, checkRunnerRoles, main });
