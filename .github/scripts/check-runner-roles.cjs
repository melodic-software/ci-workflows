"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { loadStandardsEngine, loadStandardsEngineFromRoot } = require("./load-standards-engine.cjs");
const { escapeData, escapeProperty } = require("./workflow-commands.cjs");
const { parseWorkflowDocument, readJobLines } = require("./workflow-yaml.cjs");

const RULE = "runner-roles";
const WORKFLOWS_DIRECTORY = ".github/workflows";
const RUNNER_ROLES_ENGINE_REL_PATH = path.join(
  "components",
  "runner-roles",
  "check-runner-roles.mjs",
);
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

class RunnerRolesError extends Error {}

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
  return new Set();
}

function readSharedCatalog(source, strict) {
  try {
    const parsed = JSON.parse(fs.readFileSync(source, "utf8"));
    const roles = buildRolesMap(Array.isArray(parsed?.roles) ? parsed.roles : [], { strict });
    if (roles.size === 0) throw new Error("it lists no roles");
    const modelSecrets = readSecretGroup(parsed);
    if (modelSecrets.size === 0) throw new Error("it lists no model secrets");
    return { roles, modelSecrets, source };
  } catch (error) {
    throw new RunnerRolesError(
      `The shared runner roles could not be read from ${source}, so no workflow was checked: ${error.message}. Fix ${RUNNER_ROLES_REL_PATH} in melodic-software/standards, then rerun this job.`,
    );
  }
}

function loadRunnerRolesCatalog({ standardsRoot = "", strict = false } = {}) {
  const delegated = loadStandardsEngineFromRoot(standardsRoot, RUNNER_ROLES_ENGINE_REL_PATH);
  if (delegated !== null) {
    return delegated.engine.loadRunnerRolesCatalog({ standardsRoot, strict });
  }
  const trimmedStandards = standardsRoot.trim();
  if (trimmedStandards !== "") {
    return readSharedCatalog(path.join(trimmedStandards, RUNNER_ROLES_REL_PATH), strict);
  }
  return {
    roles: buildRolesMap(DEFAULT_ROLE_DEFINITIONS, { strict }),
    modelSecrets: DEFAULT_MODEL_SECRETS,
    source: "built-in",
  };
}

const ROLES = buildRolesMap(DEFAULT_ROLE_DEFINITIONS);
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
const INTERNAL_HELPER_WORKFLOW = /^(?:\$\/|\.\/)\.github\/workflows\/_[^/@]+\.ya?ml$/u;
const FORWARDED_RUNNER_ROLE = /^\$\{\{ inputs\.runner-role \}\}$/u;
const MATRIX_LABEL = /^\$\{\{ matrix\.([\w-]+) \}\}$/u;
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

function isPlatformCheck(job, text, isPublic) {
  if (!isPublic) return false;
  const matrixKey = MATRIX_LABEL.exec(text)?.[1];
  const labels = matrixKey ? matrixValues(job, matrixKey) : [text];
  return (
    labels.some((label) => PLATFORM_LABELS.has(label)) &&
    labels.every((label) => PLATFORM_LABELS.has(label) || label === STANDARD_FALLBACK)
  );
}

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

function forwardsDeclaredRole(workflow, job, role) {
  return (
    FORWARDED_RUNNER_ROLE.test(String(role ?? "")) &&
    INTERNAL_HELPER_WORKFLOW.test(String(job.uses ?? "")) &&
    isMap(workflow?.on?.workflow_call?.inputs) &&
    Object.hasOwn(workflow.on.workflow_call.inputs, "runner-role")
  );
}

function callProblems(workflow, job, catalog) {
  const { roles } = catalog;
  const roleNames = [...roles.keys()];
  const passed = isMap(job.with) ? job.with : {};
  const [role] = valuesNamed(passed, "runner-role");
  const retired = SHARED_WORKFLOW.test(job.uses)
    ? RETIRED_INPUTS.filter((name) => valuesNamed(passed, name).length > 0)
    : [];
  return [
    ...(role === undefined || roles.has(role) || forwardsDeclaredRole(workflow, job, role)
      ? []
      : [`passes unknown runner role '${role}'; use one of ${roleNames.join(", ")}`]),
    ...retired.map(
      (name) => `passes '${name}'; the shared job names its own role, so delete that line`,
    ),
  ];
}

function jobProblems(workflow, job, isPublic, catalog) {
  if (typeof job.uses === "string") return callProblems(workflow, job, catalog);
  const { problem, role } = readRole(job, isPublic, catalog);
  if (problem) return [problem];
  return role === null ? [] : roleProblems(workflow, job, role, catalog);
}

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

function workflowFindings(root, file, isPublic, catalog) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  let workflow;
  try {
    workflow = parseWorkflowDocument(source);
  } catch (error) {
    return [{ file, message: `Could not be parsed: ${error.message}` }];
  }
  const jobLines = readJobLines(source);
  return Object.entries(workflow?.jobs ?? {}).flatMap(([jobId, job]) =>
    jobProblems(workflow, job, isPublic, catalog).map((problem) => ({
      file,
      line: jobLines.get(jobId),
      message: `Job '${jobId}' ${problem}.`,
    })),
  );
}

function checkRunnerRoles({ root, isPublic, variables = {}, strict = false, standardsRoot = "" }) {
  const delegated = loadStandardsEngineFromRoot(standardsRoot, RUNNER_ROLES_ENGINE_REL_PATH);
  if (delegated !== null) {
    return delegated.engine.checkRunnerRoles({
      root,
      isPublic,
      variables,
      strict,
      standardsRoot,
    });
  }
  const catalog = loadRunnerRolesCatalog({ standardsRoot, strict });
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

function main(env = process.env, log = (line) => process.stdout.write(`${line}\n`), argv = []) {
  const delegated = loadStandardsEngine(env, RUNNER_ROLES_ENGINE_REL_PATH);
  if (delegated !== null) {
    const delegatedEnv = {
      ...env,
      ...(delegated.fromAmbient ? { INPUT_STANDARDS_ROOT: delegated.standardsRoot } : {}),
      ...(env.INPUT_VARIABLES === undefined ? { INPUT_VARIABLES: "" } : {}),
    };
    return delegated.engine.main(argv, delegatedEnv, log);
  }
  let result;
  try {
    result = checkRunnerRoles({
      root: env.INPUT_ROOT || process.cwd(),
      isPublic: env.INPUT_VISIBILITY === "public",
      variables: JSON.parse(env.INPUT_VARIABLES?.trim() || "{}") ?? {},
      strict: env.INPUT_STRICT === "true",
      standardsRoot: env.INPUT_STANDARDS_ROOT || env["INPUT_STANDARDS-ROOT"] || "",
    });
  } catch (error) {
    if (!(error instanceof RunnerRolesError)) throw error;
    log(annotation({ message: error.message }));
    return 1;
  }
  const { findings, checkedWorkflows } = result;
  for (const finding of findings) log(annotation(finding));
  log(`${RULE}: ${findings.length} finding(s) in ${checkedWorkflows} workflow(s).`);
  return findings.length > 0 ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.env, undefined, process.argv.slice(2));
}

module.exports = Object.freeze({
  ROLES,
  loadRunnerRolesCatalog,
  checkRunnerRoles,
  main,
});
