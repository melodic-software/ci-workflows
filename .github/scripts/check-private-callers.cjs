"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  CallerReadError,
  DEFINITIONS,
  newBreaksDetailed,
  readPrivateCallers,
  readTree,
} = require("./caller-breaks.cjs");

const DEFAULT_STATUS_CONTEXT = "Private Callers";
const KNOWN_OPTION_KEYS = new Set(["report-status", "status-context", "detail-file"]);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SAFE_PUBLIC_WORDS = new Set([
  "action",
  "action.yaml",
  "action.yml",
  "actions",
  "all",
  "base",
  "call",
  "caller",
  "callers",
  "changed",
  "check",
  "checked",
  "compatible",
  "error",
  "file",
  "files",
  "head",
  "hub",
  "input",
  "inputs",
  "logs",
  "main",
  "output",
  "outputs",
  "private",
  "private caller",
  "private callers",
  "pull_request",
  "repo",
  "repository",
  "required",
  "run",
  "secret",
  "secrets",
  "status",
  "target",
  "violation",
  "violations",
  "workflow",
  "workflows",
]);

class OptionsError extends Error {}
class PrivateLeakError extends Error {}
class StatusReportError extends Error {}

const report = (line) => process.stdout.write(`${line}\n`);

function git(directory, args) {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseRepositories(raw) {
  return String(raw ?? "")
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function assertKnownOptionKeys(parsed) {
  const known = [...KNOWN_OPTION_KEYS].sort((a, b) => a.localeCompare(b)).join(", ");
  for (const key of Object.keys(parsed)) {
    if (!KNOWN_OPTION_KEYS.has(key)) {
      throw new OptionsError(
        `options-json contains unknown key ${JSON.stringify(key)} (known: ${known})`,
      );
    }
  }
}

function readOptionalBoolean(parsed, key, fallback) {
  const value = parsed[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new OptionsError(`options-json key ${key} must be a boolean`);
  }
  return value;
}

function readOptionalString(parsed, key, fallback, { allowEmpty = true } = {}) {
  const value = parsed[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") {
    throw new OptionsError(`options-json key ${key} must be a string`);
  }
  if (!allowEmpty && !value.trim()) {
    throw new OptionsError(`options-json key ${key} must not be empty`);
  }
  return allowEmpty ? value : value.trim();
}

function parseOptions(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return {
      reportStatus: false,
      statusContext: DEFAULT_STATUS_CONTEXT,
      detailFile: "",
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OptionsError("options-json is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new OptionsError("options-json must be a JSON object");
  }
  assertKnownOptionKeys(parsed);
  return {
    reportStatus: readOptionalBoolean(parsed, "report-status", false),
    statusContext: readOptionalString(parsed, "status-context", DEFAULT_STATUS_CONTEXT, {
      allowEmpty: false,
    }),
    detailFile: readOptionalString(parsed, "detail-file", ""),
  };
}

function addCandidate(set, value, { minLength = 1, allowGenericWord = false } = {}) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length < minLength) return;
  if (!allowGenericWord && SAFE_PUBLIC_WORDS.has(trimmed.toLowerCase())) return;
  set.add(trimmed);
}

function collectWithBlockIndicators(set, block, targetPrefix) {
  if (!block || typeof block !== "object") return;
  for (const value of Object.values(block)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length < 8) continue;
    if (targetPrefix && trimmed.startsWith(targetPrefix)) continue;
    addCandidate(set, trimmed, { minLength: 8 });
  }
}

function collectYamlScalarIndicators(set, document, targetPrefix) {
  if (!document || typeof document !== "object") return;
  addCandidate(set, document.name, { minLength: 4 });
  for (const job of Object.values(document.jobs ?? {})) {
    if (!job || typeof job !== "object") continue;
    addCandidate(set, job.name, { minLength: 4 });
    collectWithBlockIndicators(set, job.with, targetPrefix);
    for (const step of job.steps ?? []) {
      collectWithBlockIndicators(set, step?.with, targetPrefix);
    }
  }
}

function collectCallerFileIndicators(indicators, files, publicPathSet, targetPrefix) {
  if (!(files instanceof Map)) return;
  for (const [filePath, document] of files.entries()) {
    if (!publicPathSet.has(filePath)) {
      addCandidate(indicators, filePath, { minLength: 4, allowGenericWord: true });
      const base = path.basename(filePath);
      const stem = base.replace(/\.ya?ml$/iu, "");
      addCandidate(indicators, base, { minLength: 4 });
      addCandidate(indicators, stem, { minLength: 4 });
    }
    collectYamlScalarIndicators(indicators, document, targetPrefix);
  }
}

function collectCallerRuleIndicators(indicators, rules) {
  for (const rule of rules ?? []) {
    addCandidate(indicators, rule?.context, { minLength: 4 });
    if (!rule?.workflow) continue;
    addCandidate(indicators, rule.workflow, { minLength: 4, allowGenericWord: true });
    const stem = path.basename(rule.workflow).replace(/\.ya?ml$/iu, "");
    addCandidate(indicators, stem, { minLength: 4 });
  }
}

const STATIC_PUBLIC_DESCRIPTION_PATTERNS = [
  /^All private callers are compatible$/u,
  /^\d+ private caller compatibility violations? detected; inspect private hub run logs$/u,
  /^Private caller check failed before completing; inspect private hub run logs$/u,
];

function addWorkflowPathIndicators(indicators, workflowPath) {
  addCandidate(indicators, workflowPath, { minLength: 4, allowGenericWord: true });
  const base = path.basename(workflowPath);
  const stem = base.replace(/\.ya?ml$/iu, "");
  addCandidate(indicators, base, { minLength: 4 });
  addCandidate(indicators, stem, { minLength: 4 });
}

function collectImmutableCallerIndicators(indicators, caller, publicPathSet) {
  if (caller?.files instanceof Map) {
    for (const filePath of caller.files.keys()) {
      if (!publicPathSet.has(filePath)) addWorkflowPathIndicators(indicators, filePath);
    }
  }
  for (const rule of caller?.rules ?? []) {
    if (rule?.workflow) addWorkflowPathIndicators(indicators, rule.workflow);
  }
}

function collectImmutablePrivateIndicators({
  callers = [],
  repositories = [],
  publicPaths = [],
  repository = "",
} = {}) {
  const indicators = new Set();
  const publicPathSet = new Set(publicPaths);
  const targetShortName = repository.includes("/") ? repository.split("/")[1] : repository;

  const addRepository = (fullName) => {
    addCandidate(indicators, fullName, { minLength: 3, allowGenericWord: true });
    const shortName = fullName.includes("/") ? fullName.split("/").slice(1).join("/") : fullName;
    if (shortName.toLowerCase() !== targetShortName.toLowerCase()) {
      addCandidate(indicators, shortName, { minLength: 4 });
    }
  };

  for (const entry of repositories) {
    addRepository(entry);
  }
  for (const caller of callers) {
    if (caller?.repository) addRepository(caller.repository);
    collectImmutableCallerIndicators(indicators, caller, publicPathSet);
  }
  return [...indicators].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function collectPrivateIndicators({
  callers = [],
  repositories = [],
  publicPaths = [],
  repository = "",
} = {}) {
  const indicators = new Set(
    collectImmutablePrivateIndicators({ callers, repositories, publicPaths, repository }),
  );
  const publicPathSet = new Set(publicPaths);
  const targetPrefix = repository ? `${repository}/` : "";

  for (const caller of callers) {
    collectCallerFileIndicators(indicators, caller?.files, publicPathSet, targetPrefix);
    collectCallerRuleIndicators(indicators, caller?.rules);
  }
  return [...indicators].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function findPrivateLeaks(text, indicators = []) {
  const haystack = String(text ?? "").toLowerCase();
  if (!haystack) return [];
  const found = [];
  for (const indicator of indicators) {
    if (typeof indicator !== "string" || !indicator) continue;
    if (haystack.includes(indicator.toLowerCase())) {
      found.push(indicator);
    }
  }
  return found;
}

function assertZeroPrivateLeak(text, indicators = [], label = "public output") {
  if (findPrivateLeaks(text, indicators).length > 0) {
    throw new PrivateLeakError(
      `refused to emit ${label} because it matched a private caller indicator`,
    );
  }
}

function sanitizePublicLine(line, indicators = [], fallback) {
  if (findPrivateLeaks(line, indicators).length > 0) {
    return fallback;
  }
  return line;
}

function buildPublicStatusPayload({
  violationCount = 0,
  failed = false,
  context = DEFAULT_STATUS_CONTEXT,
} = {}) {
  const trimmedContext = String(context ?? "").trim() || DEFAULT_STATUS_CONTEXT;
  if (failed) {
    return {
      state: "failure",
      context: trimmedContext,
      description: "Private caller check failed before completing; inspect private hub run logs",
    };
  }
  if (violationCount > 0) {
    const noun = violationCount === 1 ? "violation" : "violations";
    return {
      state: "failure",
      context: trimmedContext,
      description: `${violationCount} private caller compatibility ${noun} detected; inspect private hub run logs`,
    };
  }
  return {
    state: "success",
    context: trimmedContext,
    description: "All private callers are compatible",
  };
}

function filterConfiguredContextIndicator(indicators, configuredContext = "") {
  const allowedContext = String(configuredContext ?? "")
    .trim()
    .toLowerCase();
  if (!allowedContext) return indicators;
  return indicators.filter((indicator) => String(indicator ?? "").toLowerCase() !== allowedContext);
}

function isStaticPublicDescription(description) {
  const text = String(description ?? "");
  return STATIC_PUBLIC_DESCRIPTION_PATTERNS.some((pattern) => pattern.test(text));
}

function postCommitStatus({
  repository,
  sha,
  payload,
  token = "",
  indicators = [],
  immutableIndicators = [],
  configuredContext = "",
}) {
  if (!REPO_PATTERN.test(String(repository ?? ""))) {
    throw new StatusReportError(
      "failed to post commit status because target repository is not in owner/repo form",
    );
  }
  if (!SHA_PATTERN.test(String(sha ?? ""))) {
    throw new StatusReportError(
      "failed to post commit status because head commit SHA could not be resolved",
    );
  }
  if (!isStaticPublicDescription(payload?.description)) {
    assertZeroPrivateLeak(payload?.description, indicators, "commit status description");
  }
  if (payload?.state !== "success" && payload?.state !== "failure") {
    assertZeroPrivateLeak(payload?.state, indicators, "commit status state");
  }
  const configuredTrimmed = String(configuredContext ?? "").trim();
  const payloadContext = String(payload?.context ?? "").trim();
  if (immutableIndicators.length === 0 && payloadContext !== DEFAULT_STATUS_CONTEXT) {
    throw new PrivateLeakError(
      "refused to emit custom commit status context without private repository indicators; set PRIVATE_REPOSITORIES or use the default status-context",
    );
  }
  assertZeroPrivateLeak(
    payload?.context,
    immutableIndicators,
    "commit status context (change status-context so it does not match a private repository or workflow path)",
  );
  if (!configuredTrimmed || payloadContext !== configuredTrimmed) {
    assertZeroPrivateLeak(
      payload?.context,
      filterConfiguredContextIndicator(indicators, configuredContext),
      "commit status context (change status-context)",
    );
  }
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
  try {
    execFileSync(
      "gh",
      [
        "api",
        "--method",
        "POST",
        `repos/${repository}/statuses/${sha}`,
        "-f",
        `state=${payload.state}`,
        "-f",
        `context=${payload.context}`,
        "-f",
        `description=${payload.description}`,
      ],
      {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    throw new StatusReportError(
      "failed to post commit status to target repository; verify status-token permissions and rerun this job",
    );
  }
}

function resolveHeadSha(directory, headRef) {
  try {
    const sha = git(directory, ["rev-parse", "--verify", `${headRef}^{commit}`]).trim();
    return SHA_PATTERN.test(sha) ? sha : "";
  } catch {
    return "";
  }
}

function resolveMergeBase(directory, baseRef, headRef) {
  try {
    return git(directory, ["merge-base", baseRef, headRef]).trim();
  } catch {
    throw new CallerReadError(
      "caller check could not determine the merge base against the target repository; rerun this job",
    );
  }
}

function writeDetailFile(detailFile, payload) {
  if (!detailFile) return;
  fs.mkdirSync(path.dirname(detailFile), { recursive: true });
  fs.writeFileSync(detailFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function run({ baseRef, headRef, repository, directory, repositories, token, detailFile }) {
  const headSha = resolveHeadSha(directory, headRef);
  const mergeBase = resolveMergeBase(directory, baseRef, headRef);
  const definitions = git(directory, [
    "diff",
    "--name-only",
    "--no-renames",
    mergeBase,
    headRef,
    "--",
    ".github/",
  ])
    .split("\n")
    .filter((entry) => DEFINITIONS.test(entry));

  const baseIndicators = collectPrivateIndicators({
    repositories,
    publicPaths: definitions,
    repository,
  });

  if (definitions.length === 0) {
    writeDetailFile(detailFile, {
      repository,
      checkedFiles: 0,
      callerCount: 0,
      violations: [],
    });
    return {
      checked: 0,
      callerCount: 0,
      headSha,
      redactedFindings: [],
      privateIndicators: baseIndicators,
      immutableIndicators: baseIndicators,
    };
  }

  const before = readTree({ directory, revision: mergeBase, repository });
  const after = readTree({ directory, revision: headRef, repository });
  const callers = readPrivateCallers({
    repository,
    repositories,
    token,
    redactErrors: true,
  });
  const privateIndicators = collectPrivateIndicators({
    callers,
    repositories,
    publicPaths: definitions,
    repository,
  });
  const immutableIndicators = collectImmutablePrivateIndicators({
    callers,
    repositories,
    publicPaths: definitions,
    repository,
  });
  const detailed = newBreaksDetailed({ before, after, callers, repository });
  writeDetailFile(detailFile, {
    repository,
    checkedFiles: definitions.length,
    callerCount: callers.length,
    violations: detailed,
  });
  const redactedFindings = detailed.map(({ sanitizedProblem, brokenCallers }) =>
    sanitizePublicLine(
      `${sanitizedProblem}; this would break ${brokenCallers.length} private caller(s) on main`,
      privateIndicators,
      `a private caller compatibility violation was detected; this would break ${brokenCallers.length} private caller(s) on main`,
    ),
  );
  return {
    checked: definitions.length,
    callerCount: callers.length,
    headSha,
    redactedFindings,
    privateIndicators,
    immutableIndicators,
  };
}

function reportStatusIfEnabled({
  options,
  repository,
  headSha,
  payload,
  statusToken,
  indicators,
  immutableIndicators = [],
}) {
  if (!options.reportStatus) return true;
  try {
    postCommitStatus({
      repository,
      sha: headSha,
      payload,
      token: statusToken,
      indicators,
      immutableIndicators,
      configuredContext: options.statusContext,
    });
    report(
      sanitizePublicLine(
        `Reported commit status "${payload.context}" (${payload.state}) for ${repository}@${headSha.slice(0, 12)}.`,
        indicators,
        `Reported commit status (${payload.state}) for target commit.`,
      ),
    );
    return true;
  } catch (error) {
    report(`::error::${error.message}`);
    return false;
  }
}

function seedInitialIndicators(repositories, repository, env) {
  const hubRepository =
    env.GITHUB_REPOSITORY && env.GITHUB_REPOSITORY !== repository ? env.GITHUB_REPOSITORY : "";
  const seededRepositories = hubRepository
    ? [...new Set([...repositories, hubRepository])]
    : repositories;
  return collectImmutablePrivateIndicators({
    repositories: seededRepositories,
    repository,
  });
}

function main(argv, env = process.env) {
  const [baseRef, headRef = "HEAD", repository = env.GITHUB_REPOSITORY] = argv;
  if (!baseRef || !repository) {
    process.stderr.write("usage: check-private-callers.cjs <base-ref> [head-ref] [repository]\n");
    return 2;
  }

  let options;
  try {
    options = parseOptions(env.PRIVATE_CALLER_OPTIONS_JSON);
  } catch (error) {
    report(`::error::check-private-callers: ${error.message}`);
    return 2;
  }

  const directory = env.TARGET_DIR || ".";
  const repositories = parseRepositories(env.PRIVATE_REPOSITORIES);
  const detailFile = options.detailFile || env.PRIVATE_CALLER_DETAIL_FILE || "";
  const statusToken = env.PRIVATE_CALLER_STATUS_TOKEN || env.GH_TOKEN || "";
  const initialIndicators = seedInitialIndicators(repositories, repository, env);

  let result;
  try {
    result = run({
      baseRef,
      headRef,
      repository,
      directory,
      repositories,
      token: env.GH_TOKEN || "",
      detailFile,
    });
  } catch (error) {
    const safeError =
      error instanceof CallerReadError
        ? sanitizePublicLine(
            error.message,
            initialIndicators,
            "private caller check failed before verifying all private callers; rerun this job",
          )
        : "private caller check failed before verifying all private callers; rerun this job";
    report(`::error::${safeError}`);
    reportStatusIfEnabled({
      options,
      repository,
      headSha: resolveHeadSha(directory, headRef),
      payload: buildPublicStatusPayload({
        failed: true,
        context: options.statusContext,
      }),
      statusToken,
      indicators: initialIndicators,
      immutableIndicators: initialIndicators,
    });
    return 1;
  }

  for (const finding of result.redactedFindings) {
    report(
      `::error::${sanitizePublicLine(
        finding,
        result.privateIndicators,
        "a private caller compatibility violation was detected; inspect private hub run logs",
      )}`,
    );
  }
  report(
    sanitizePublicLine(
      `Checked ${result.checked} changed workflow or action file(s) against ${result.callerCount} private caller(s): ${result.redactedFindings.length} violation(s).`,
      result.privateIndicators,
      `Checked ${result.checked} changed workflow or action file(s) against ${result.callerCount} private caller(s): ${result.redactedFindings.length} violation(s).`,
    ),
  );

  const statusPosted = reportStatusIfEnabled({
    options,
    repository,
    headSha: result.headSha,
    payload: buildPublicStatusPayload({
      violationCount: result.redactedFindings.length,
      context: options.statusContext,
    }),
    statusToken,
    indicators: [...new Set([...result.privateIndicators, ...initialIndicators])],
    immutableIndicators: [...new Set([...result.immutableIndicators, ...initialIndicators])],
  });

  return result.redactedFindings.length === 0 && statusPosted ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = Object.freeze({
  DEFAULT_STATUS_CONTEXT,
  OptionsError,
  PrivateLeakError,
  StatusReportError,
  assertZeroPrivateLeak,
  buildPublicStatusPayload,
  collectPrivateIndicators,
  findPrivateLeaks,
  main,
  parseOptions,
  postCommitStatus,
  run,
  sanitizePublicLine,
});
