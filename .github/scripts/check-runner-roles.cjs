"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { escapeData, escapeProperty } = require("./workflow-commands.cjs");
const { parseWorkflowDocument } = require("./workflow-yaml.cjs");

const RULE = "runner-roles";
const WORKFLOWS_DIRECTORY = ".github/workflows";
const RUNNER_ROLES_REL_PATH = path.join("components", "runner-roles", "runner-roles.json");
const LIGHT_FALLBACK = "ubuntu-slim";
const STANDARD_FALLBACK = "ubuntu-24.04";
const SMALL_MACHINE_MINUTES = 15;
const LIGHT_FALLBACKS = new Set([LIGHT_FALLBACK, STANDARD_FALLBACK]);
const DEFAULT_ROLE_DEFINITIONS = Object.freeze([
  {
    role: "LIGHT",
    defaultRunner: LIGHT_FALLBACK,
    credentialsAllowed: false,
    capabilities: { compute: "small", containers: false, modelSecrets: false },
  },
  {
    role: "BUILD",
    defaultRunner: STANDARD_FALLBACK,
    credentialsAllowed: false,
    capabilities: {
      compute: "standard",
      containers: true,
      modelSecrets: false,
    },
  },
  {
    role: "AGENT",
    defaultRunner: STANDARD_FALLBACK,
    credentialsAllowed: false,
    capabilities: {
      compute: "standard",
      containers: false,
      modelSecrets: true,
    },
  },
  {
    role: "HOSTED_LIGHT",
    defaultRunner: LIGHT_FALLBACK,
    credentialsAllowed: true,
    capabilities: { compute: "small", containers: false, modelSecrets: false },
  },
  {
    role: "HOSTED_BUILD",
    defaultRunner: STANDARD_FALLBACK,
    credentialsAllowed: true,
    capabilities: {
      compute: "standard",
      containers: true,
      modelSecrets: false,
    },
  },
]);
const DEFAULT_MODEL_SECRETS = new Set([
  "AGENT_CREDENTIAL",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CUSTOM_AGENT_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
]);

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function resolveRoleFallback(entry, roleName) {
  if (typeof entry.defaultRunner === "string" && entry.defaultRunner.trim() !== "") {
    return entry.defaultRunner.trim();
  }
  return roleName.includes("LIGHT") ? LIGHT_FALLBACK : STANDARD_FALLBACK;
}

function allowsModelSecrets(entry, capabilities, roleName) {
  if (typeof capabilities.modelSecrets === "boolean") return capabilities.modelSecrets;
  const groups = Array.isArray(entry.allowedSecretGroups)
    ? entry.allowedSecretGroups
    : Array.isArray(capabilities.allowedSecretGroups)
      ? capabilities.allowedSecretGroups
      : [];
  return groups.includes("modelCredentials") || roleName === "AGENT";
}

function toRoleTraits(entry, roleName, strict) {
  const capabilities = isMap(entry.capabilities) ? entry.capabilities : {};
  const fallback = resolveRoleFallback(entry, roleName);
  const small =
    capabilities.compute === undefined
      ? fallback === LIGHT_FALLBACK
      : capabilities.compute === "small" || capabilities.compute === "light";
  const containers =
    typeof capabilities.containers === "boolean"
      ? capabilities.containers
      : roleName === "BUILD" || roleName === "HOSTED_BUILD";
  const credentials =
    typeof entry.credentialsAllowed === "boolean"
      ? entry.credentialsAllowed
      : capabilities.trustBoundary === "github-hosted" ||
        capabilities.trustBoundary === "immutable-hosted";
  const modelSecrets = allowsModelSecrets(entry, capabilities, roleName);
  const acceptedFallbacks = strict || !small ? new Set([fallback]) : LIGHT_FALLBACKS;
  return {
    fallback,
    acceptedFallbacks,
    ...(small ? { small: true } : {}),
    ...(containers ? { containers: true } : {}),
    ...(credentials ? { credentials: true } : {}),
    ...(modelSecrets ? { modelSecrets: true } : {}),
  };
}

function buildRolesMap(entries, { strict = false } = {}) {
  const roles = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.role !== "string" || entry.role.trim() === "") continue;
    const roleName = entry.role.trim();
    roles.set(roleName, toRoleTraits(entry, roleName, strict));
  }
  return roles;
}

function readSecretGroup(parsed) {
  const candidates = [
    parsed?.secretGroups?.modelCredentials?.secrets,
    parsed?.secretGroups?.modelCredentials,
    parsed?.capabilitySecrets?.modelCredentials,
    parsed?.modelCredentials,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return new Set(
        candidate
          .filter((item) => typeof item === "string" && item.trim() !== "")
          .map((item) => item.trim().toUpperCase()),
      );
    }
  }
  return DEFAULT_MODEL_SECRETS;
}

function loadRunnerRolesCatalog({ standardsRoot = "", catalogPath = "", strict = false } = {}) {
  const trimmedCatalog = catalogPath.trim();
  const trimmedStandards = standardsRoot.trim();
  const resolvedPath =
    trimmedCatalog || (trimmedStandards ? path.join(trimmedStandards, RUNNER_ROLES_REL_PATH) : "");
  if (resolvedPath !== "" && fs.existsSync(resolvedPath)) {
    const parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    if (Array.isArray(parsed?.roles) && parsed.roles.length > 0) {
      return {
        roles: buildRolesMap(parsed.roles, { strict }),
        modelSecrets: readSecretGroup(parsed),
        source: resolvedPath,
      };
    }
  }
  return {
    roles: buildRolesMap(DEFAULT_ROLE_DEFINITIONS, { strict }),
    modelSecrets: DEFAULT_MODEL_SECRETS,
    source: "built-in",
  };
}

const ROLES = buildRolesMap(DEFAULT_ROLE_DEFINITIONS);
/** A job whose caller picks the role must be safe on every one of them. */
const CALLER_CHOICE = {
  label: "a role its caller chooses",
  traits: { small: true },
};
const PLATFORM_LABELS = new Set(["ubuntu-24.04-arm", "windows-2025", "macos-26"]);
const RETIRED_INPUTS = ["runner", "agent-runner", "control-runner"];
const MOVABLE_WRITES = new Set(["issues", "pull-requests"]);
const NAMED_ROLE = /^\$\{\{ vars\.RUNNER_ROLE_([A-Z_]+) \|\| '([^']+)' \}\}$/u;
const CHOSEN_ROLE_EXPRESSION = `\${{ vars[format('RUNNER_ROLE_{0}', inputs.runner-role)] || (contains(inputs.runner-role, 'LIGHT') && '${LIGHT_FALLBACK}' || '${STANDARD_FALLBACK}') }}`;
const CHOSEN_ROLE_STATIC_FALLBACK =
  /^\$\{\{ vars\[format\('RUNNER_ROLE_\{0\}', inputs\.runner-role\)\] \|\| '([^']+)' \}\}$/u;
const CHOSEN_ROLE_PREFIX =
  /^\$\{\{ vars\[format\('RUNNER_ROLE_\{0\}', inputs\.runner-role\)\] \|\| /u;
const GITHUB_UBUNTU_LABEL = /^ubuntu-(?:slim|\d+\.\d+(?:-arm)?)$/u;
const SHARED_WORKFLOW = /^(?:melodic-software\/ci-workflows\/|\$\/|\.\/)/iu;
const MATRIX_LABEL = /^\$\{\{ matrix\.([\w-]+) \}\}$/u;
/** A quoted `}}` does not end an expression, so literals match as one unit. */
const EXPRESSION = /\$\{\{(?:'[^']*'|[^'])*?\}\}/gu;
const STRING_LITERAL = /'[^']*'/gu;
const SECRETS_CONTEXT = /(?<![\w.-])secrets\b(?:\.([A-Za-z_][\w-]*))?/giu;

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
    [matrix, ...include].every((map) => Object.keys(map).every((name) => !name.includes("${{")));
  return isLiteral ? [...lists.flat(), ...include.flatMap((entry) => valuesNamed(entry, key))] : [];
}

/** Whether `runs-on` needs no role: a public repository's platform check. */
function isPlatformCheck(job, text, isPublic) {
  if (!isPublic) return false;
  const matrixKey = MATRIX_LABEL.exec(text)?.[1];
  const labels = matrixKey ? matrixValues(job, matrixKey) : [text];
  return (
    labels.some((label) => PLATFORM_LABELS.has(label)) &&
    labels.every((label) => PLATFORM_LABELS.has(label) || label === STANDARD_FALLBACK)
  );
}

/** The role `runs-on` names, null when it needs none, or a `problem`. */
function readRole(job, isPublic, catalog) {
  const { roles } = catalog;
  const roleNames = [...roles.keys()];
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
    const traits = roles.get(label);
    if (!traits)
      return {
        problem: `names unknown runner role '${label}'; use one of ${roleNames.join(", ")}`,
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
      typeof permissions === "string" ? `permissions: ${permissions}` : "undeclared permissions",
    ];
  return Object.entries(permissions)
    .filter(([scope, access]) => access === "write" && !MOVABLE_WRITES.has(scope))
    .map(([scope]) => `${scope}: write`);
}

/** Every string value under `node`, with its line breaks as they are. */
function strings(node) {
  if (typeof node === "string") return [node];
  return node !== null && typeof node === "object" ? Object.values(node).flatMap(strings) : [];
}

function refusedSecrets(node, allowModelSecrets, allowedModelSecrets) {
  const refused = [];
  const expressions = strings(node).flatMap((text) => [...text.matchAll(EXPRESSION)]);
  for (const [expression] of expressions) {
    const code = expression.replace(STRING_LITERAL, "''");
    for (const [, name] of code.matchAll(SECRETS_CONTEXT)) {
      const secret = name?.toUpperCase();
      if (secret === undefined)
        refused.push("the secrets context in a form other than secrets.NAME");
      else if (secret !== "GITHUB_TOKEN" && !(allowModelSecrets && allowedModelSecrets.has(secret)))
        refused.push(`secret ${secret}`);
    }
  }
  return [...new Set(refused)];
}

/** What the job holds that a machine outside GitHub must never receive. */
function heldCredentials(workflow, job, { modelSecrets = false }, allowedModelSecrets) {
  return [
    ...refusedPermissions(job.permissions ?? workflow.permissions),
    ...(job.environment !== undefined && !modelSecrets ? ["a deployment environment"] : []),
    ...refusedSecrets([workflow.env, job], modelSecrets, allowedModelSecrets),
  ];
}

function roleProblems(workflow, job, { label, traits }, catalog) {
  const problems = [];
  const held = traits.credentials
    ? []
    : heldCredentials(workflow, job, traits, catalog.modelSecrets);
  if (held.length > 0)
    problems.push(
      `holds ${held.join(", ")} on ${label}, which may leave GitHub; use HOSTED_LIGHT or HOSTED_BUILD`,
    );
  if (!traits.containers && (job.container ?? job.services) !== undefined)
    problems.push(`runs a container on ${label}; only BUILD and HOSTED_BUILD run containers`);
  const minutes = job["timeout-minutes"];
  if (traits.small && !(typeof minutes === "number" && minutes <= SMALL_MACHINE_MINUTES))
    problems.push(
      `needs timeout-minutes of ${SMALL_MACHINE_MINUTES} or less on ${label}, because the small machine stops a job then`,
    );
  return problems;
}

function callProblems(job, catalog) {
  const { roles } = catalog;
  const roleNames = [...roles.keys()];
  const passed = isMap(job.with) ? job.with : {};
  const [role] = valuesNamed(passed, "runner-role");
  const retired = SHARED_WORKFLOW.test(job.uses)
    ? RETIRED_INPUTS.filter((name) => valuesNamed(passed, name).length > 0)
    : [];
  return [
    ...(role === undefined || roles.has(role)
      ? []
      : [`passes unknown runner role '${role}'; use one of ${roleNames.join(", ")}`]),
    ...retired.map(
      (name) => `passes '${name}'; the shared job names its own role, so delete that line`,
    ),
  ];
}

function jobProblems(workflow, job, isPublic, catalog) {
  if (typeof job.uses === "string") return callProblems(job, catalog);
  const { problem, role } = readRole(job, isPublic, catalog);
  if (problem) return [problem];
  return role === null ? [] : roleProblems(workflow, job, role, catalog);
}

/** Problems with the role variables a repository that is not public receives. */
function variableProblems(variables, catalog) {
  return [...catalog.roles].flatMap(([role, { credentials, fallback }]) => {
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
  const start = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/u.test(line));
  if (start < 0) return undefined;
  const escaped = jobId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const keyPattern = new RegExp(`^\\s+["']?${escaped}["']?:\\s*(?:#.*)?$`, "u");
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/u.test(line) && !line.startsWith("#")) break;
    if (keyPattern.test(line)) return i + 1;
  }
  return undefined;
}

function workflowFindings(root, file, isPublic, catalog) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  let workflow;
  try {
    workflow = parseWorkflowDocument(source);
  } catch (error) {
    return [{ file, message: `Could not be parsed: ${error.message}` }];
  }
  return Object.entries(workflow?.jobs ?? {}).flatMap(([jobId, job]) =>
    jobProblems(workflow, job, isPublic, catalog).map((problem) => ({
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
function checkRunnerRoles({
  root,
  isPublic,
  variables = {},
  strict = false,
  standardsRoot = "",
  catalogPath = "",
}) {
  const catalog = loadRunnerRolesCatalog({
    standardsRoot,
    catalogPath,
    strict,
  });
  const directory = path.join(root, WORKFLOWS_DIRECTORY);
  const files = fs.existsSync(directory)
    ? fs
        .readdirSync(directory)
        .filter((name) => /\.ya?ml$/u.test(name))
        .sort()
    : [];
  const findings = [
    ...(isPublic ? [] : variableProblems(variables, catalog)).map((message) => ({
      message,
    })),
    ...files.flatMap((name) =>
      workflowFindings(root, `${WORKFLOWS_DIRECTORY}/${name}`, isPublic, catalog),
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

function main(env = process.env, log = (line) => process.stdout.write(`${line}\n`)) {
  const { findings, checkedWorkflows } = checkRunnerRoles({
    root: env.INPUT_ROOT || process.cwd(),
    isPublic: env.INPUT_VISIBILITY === "public",
    variables: JSON.parse(env.INPUT_VARIABLES?.trim() || "{}") ?? {},
    strict: env.INPUT_STRICT === "true",
    standardsRoot: env.INPUT_STANDARDS_ROOT || env["INPUT_STANDARDS-ROOT"] || "",
  });
  for (const finding of findings) log(annotation(finding));
  log(`${RULE}: ${findings.length} finding(s) in ${checkedWorkflows} workflow(s).`);
  return findings.length > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = Object.freeze({
  ROLES,
  DEFAULT_MODEL_SECRETS,
  loadRunnerRolesCatalog,
  checkRunnerRoles,
  main,
});
