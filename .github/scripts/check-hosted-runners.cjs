"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const RULE = "private-hosted-runner";
// https://docs.github.com/en/actions/reference/runners/github-hosted-runners
// https://docs.github.com/en/actions/reference/runners/larger-runners
const HOSTED_LABEL = /^(?:ubuntu|windows|macos|xcode)-/iu;
const PRIVATE_RUNNER_SWITCHES = new Map([
  [
    `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
    "melodic-ubuntu-24.04-x64",
  ],
  [
    `\${{ vars.PRIVATE_CI_CONTROL_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
    "melodic-ubuntu-24.04-x64",
  ],
  [
    `\${{ vars.PRIVATE_CI_REVIEW_RUNNER || 'melodic-review-ubuntu-24.04-x64' }}`,
    "melodic-review-ubuntu-24.04-x64",
  ],
]);
const EXPRESSION = /^\$\{\{\s*(.*?)\s*\}\}$/u;
const WORKFLOWS_DIRECTORY = ".github/workflows";
const EXCEPTIONS_FILE = ".github/runner-policy.json";
const SELF_REPOSITORY = "melodic-software/ci-workflows";
const SELF_ROOT = path.join(__dirname, "..", "..");
const ENFORCED_VISIBILITIES = new Set(["private", "internal"]);
const MAX_DEPTH = 8;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Blank a single leading `---`, which `parseWorkflow` rejects, keeping line numbers. */
function stripLeadingDocumentStart(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^---(?:\s*(?:#.*)?)?$/u.test(lines[index])) {
      lines[index] = "";
      return lines.join("\n");
    }
    break;
  }
  return source;
}

function readWorkflow(root, relativePath) {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  return { source, document: parseWorkflow(stripLeadingDocumentStart(source)) };
}

/** Values an `inputs.<name>` reference can take when no caller supplies it, or null. */
function declaredInputValues(document, name) {
  const on = isPlainObject(document?.on) ? document.on : {};
  const values = [];
  for (const trigger of ["workflow_call", "workflow_dispatch"]) {
    const spec = isPlainObject(on[trigger]?.inputs)
      ? on[trigger].inputs[name]
      : undefined;
    if (!isPlainObject(spec)) continue;
    if (spec.default !== undefined && spec.default !== null)
      values.push(spec.default);
    if (Array.isArray(spec.options)) values.push(...spec.options);
  }
  return values.length > 0 ? values : null;
}

const sameValue = (left, right) =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * The values `matrix.<key>` takes across the combinations GitHub runs: the
 * product of the base keys, less `exclude` matches, plus `include` entries.
 * Null when the matrix is not a literal the audit can expand.
 */
function matrixValues(matrix, key) {
  if (!isPlainObject(matrix)) return null;
  let combinations = [{}];
  for (const [name, values] of Object.entries(matrix)) {
    if (name === "include" || name === "exclude") continue;
    if (!Array.isArray(values)) return null;
    combinations = combinations.flatMap((combination) =>
      values.map((value) => ({ ...combination, [name]: value })),
    );
  }
  const excludes = Array.isArray(matrix.exclude) ? matrix.exclude : [];
  const values = combinations
    .filter(
      (combination) =>
        !excludes.some(
          (exclude) =>
            isPlainObject(exclude) &&
            Object.entries(exclude).every(([name, value]) =>
              sameValue(combination[name], value),
            ),
        ),
    )
    .filter((combination) => Object.hasOwn(combination, key))
    .map((combination) => combination[key]);
  for (const entry of Array.isArray(matrix.include) ? matrix.include : []) {
    if (isPlainObject(entry) && Object.hasOwn(entry, key))
      values.push(entry[key]);
  }
  return values.length > 0 ? values : null;
}

/**
 * A scope answers `inputs.<name>` and `matrix.<key>` with candidate values,
 * each paired with the scope that resolves it; anything else is null.
 */
function makeScope({ document, job, supplied, parent }) {
  return {
    lookup(expression) {
      const input = /^inputs\.([A-Za-z_][\w-]*)$/u.exec(expression);
      if (input) {
        if (supplied && Object.hasOwn(supplied, input[1])) {
          return [{ value: supplied[input[1]], scope: parent }];
        }
        const values = declaredInputValues(document, input[1]);
        return values?.map((value) => ({ value, scope: this }));
      }
      const key = /^matrix\.([A-Za-z_][\w-]*)$/u.exec(expression);
      const values = key ? matrixValues(job?.strategy?.matrix, key[1]) : null;
      return values?.map((value) => ({ value, scope: this }));
    },
  };
}

/**
 * Resolve a `runs-on`-shaped value (string, list or `group`/`labels` object)
 * to the label sets it can select. A null label set is a runner group with no
 * labels; an `unresolved` entry is text this offline audit cannot evaluate.
 * An exact private runner switch counts as its self-hosted fallback label.
 */
function resolveTargets(value, scope, depth = 0) {
  if (Array.isArray(value)) {
    let labelSets = [[]];
    const unresolved = [];
    for (const entry of value) {
      const part = resolveTargets(entry, scope, depth);
      unresolved.push(...part.unresolved);
      labelSets = labelSets.flatMap((set) =>
        part.labelSets.map((labels) => [...set, ...(labels ?? [])]),
      );
    }
    return { labelSets, unresolved };
  }
  if (isPlainObject(value)) {
    if (value.labels === undefined || value.labels === null)
      return { labelSets: [null], unresolved: [] };
    return resolveTargets([value.labels].flat(), scope, depth);
  }
  const text = PRIVATE_RUNNER_SWITCHES.get(value) ?? String(value);
  if (!text.includes("${{")) return { labelSets: [[text]], unresolved: [] };
  const match = EXPRESSION.exec(text.trim());
  const candidates =
    match && scope && depth < MAX_DEPTH ? scope.lookup(match[1]) : null;
  if (!candidates) return { labelSets: [], unresolved: [text] };
  const result = { labelSets: [], unresolved: [] };
  for (const candidate of candidates) {
    const part = resolveTargets(candidate.value, candidate.scope, depth + 1);
    result.labelSets.push(...part.labelSets);
    result.unresolved.push(...part.unresolved);
  }
  return result;
}

/** The GitHub-hosted label a label set selects, or null for a self-hosted or group target. */
function hostedLabel(labelSet) {
  if (labelSet === null) return null;
  if (labelSet.some((label) => label.trim().toLowerCase() === "self-hosted"))
    return null;
  return labelSet.find((label) => HOSTED_LABEL.test(label.trim())) ?? null;
}

function targetProblems(value, scope, subject, hosted) {
  const { labelSets, unresolved } = resolveTargets(value, scope);
  return [
    ...unresolved.map(
      (text) =>
        `${subject} '${text}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    ),
    ...[...new Set(labelSets.map(hostedLabel).filter(Boolean))].map(hosted),
  ];
}

function calleePath(uses, root, selfRoot) {
  const local = /^(?:\.|\$)\/(\.github\/workflows\/[^/@]+\.ya?ml)$/u.exec(uses);
  if (local) return { root, file: local[1], local: true };
  const remote =
    /^([^/]+\/[^/]+)\/(\.github\/workflows\/[^/@]+\.ya?ml)@.+$/u.exec(uses);
  if (remote && remote[1].toLowerCase() === SELF_REPOSITORY && selfRoot) {
    return { root: selfRoot, file: remote[2], local: false };
  }
  return null;
}

/** Why a job would run on a GitHub-hosted runner, or cannot be shown not to. */
function jobProblems({ root, selfRoot, job, scope, exceptions, seen }) {
  if (typeof job?.uses !== "string") {
    return job?.["runs-on"] === undefined
      ? []
      : targetProblems(
          job["runs-on"],
          scope,
          "runs-on",
          (label) => `runs on GitHub-hosted runner '${label}'`,
        );
  }
  const callee = calleePath(job.uses, root, selfRoot);
  if (callee === null) {
    const runner = isPlainObject(job.with) ? job.with.runner : undefined;
    return runner === undefined
      ? []
      : targetProblems(
          runner,
          scope,
          `passes ${job.uses} runner`,
          (label) => `passes GitHub-hosted runner '${label}' to ${job.uses}`,
        );
  }
  const key = `${callee.root}::${callee.file}`;
  if (seen.has(key)) return [];
  let document;
  try {
    document = readWorkflow(callee.root, callee.file).document;
  } catch (error) {
    return [`called workflow ${job.uses} could not be read (${error.message})`];
  }
  const supplied = isPlainObject(job.with) ? job.with : {};
  const problems = [];
  for (const [calleeJobId, calleeJob] of Object.entries(document?.jobs ?? {})) {
    if (callee.local && exceptions.has(`${callee.file}#${calleeJobId}`))
      continue;
    for (const problem of jobProblems({
      root: callee.root,
      selfRoot,
      job: calleeJob,
      scope: makeScope({ document, job: calleeJob, supplied, parent: scope }),
      exceptions: callee.local ? exceptions : new Set(),
      seen: new Set([...seen, key]),
    })) {
      problems.push(`${job.uses} job '${calleeJobId}': ${problem}`);
    }
  }
  return problems;
}

/**
 * Exempt job keys from runner-policy JSON text, plus a message for each entry
 * that lacks the `reason` and `justification` the runner-policy schema requires.
 */
function parseExceptions(text) {
  const exceptions = new Set();
  const invalid = [];
  if (text === null) return { exceptions, invalid };
  const policy = JSON.parse(text);
  for (const [key, entry] of Object.entries(
    isPlainObject(policy?.exceptions) ? policy.exceptions : {},
  )) {
    const missing = ["reason", "justification"].filter(
      (field) =>
        typeof entry?.[field] !== "string" || !/\S/u.test(entry[field]),
    );
    if (missing.length === 0) exceptions.add(key);
    else
      invalid.push(
        `exception '${key}' in ${EXCEPTIONS_FILE} has no ${missing.join(" or ")}, so it exempts nothing`,
      );
  }
  return { exceptions, invalid };
}

function jobLine(source, jobId) {
  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/u.test(line));
  const escaped = jobId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`^\\s+["']?${escaped}["']?:\\s*(?:#.*)?$`, "u");
  const index = lines.findIndex((line, i) => i > start && pattern.test(line));
  return index < 0 ? undefined : index + 1;
}

/**
 * Audit every workflow under `<root>/.github/workflows` for jobs that would run
 * on GitHub-hosted runners. A workflow whose only trigger is `workflow_call` is
 * audited through its local callers, with the inputs they pass. `policyText`
 * is the runner-policy file's content (null when absent); by default it is
 * read from `root`.
 */
function checkHostedRunners({ root, selfRoot = SELF_ROOT, policyText }) {
  const findings = [];
  const directory = path.join(root, WORKFLOWS_DIRECTORY);
  if (!fs.existsSync(directory)) return { findings, checkedWorkflows: 0 };
  let exceptions;
  try {
    const policyFile = path.join(root, EXCEPTIONS_FILE);
    const parsed = parseExceptions(
      policyText !== undefined
        ? policyText
        : fs.existsSync(policyFile)
          ? fs.readFileSync(policyFile, "utf8")
          : null,
    );
    exceptions = parsed.exceptions;
    for (const message of parsed.invalid)
      findings.push({ file: EXCEPTIONS_FILE, message });
  } catch (error) {
    findings.push({
      file: EXCEPTIONS_FILE,
      message: `${EXCEPTIONS_FILE} could not be read: ${error.message}`,
    });
    return { findings, checkedWorkflows: 0 };
  }
  const files = fs
    .readdirSync(directory)
    .filter((name) => /\.ya?ml$/u.test(name))
    .sort()
    .map((name) => `${WORKFLOWS_DIRECTORY}/${name}`);
  for (const file of files) {
    let workflow;
    try {
      workflow = readWorkflow(root, file);
    } catch (error) {
      findings.push({
        file,
        message: `${file} could not be parsed, so its runners cannot be audited: ${error.message}`,
      });
      continue;
    }
    const { source, document } = workflow;
    const on = document?.on;
    const triggers = isPlainObject(on) ? Object.keys(on) : [on].flat();
    if (triggers.length === 1 && triggers[0] === "workflow_call") continue;
    for (const [jobId, job] of Object.entries(
      isPlainObject(document?.jobs) ? document.jobs : {},
    )) {
      const key = `${file}#${jobId}`;
      if (exceptions.has(key)) continue;
      for (const problem of jobProblems({
        root,
        selfRoot,
        job,
        scope: makeScope({ document, job }),
        exceptions,
        seen: new Set(),
      })) {
        findings.push({
          file,
          line: jobLine(source, jobId),
          message: `job '${jobId}' ${problem}. A private repository pays for GitHub-hosted minutes: route the job to a self-hosted runner, use one of the runner switches in docs/automation-policy.md, or record a reviewed exception for '${key}' in ${EXCEPTIONS_FILE}.`,
        });
      }
    }
  }
  return { findings, checkedWorkflows: files.length };
}

function escapeData(text) {
  return String(text)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function escapeProperty(text) {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

function formatErrorAnnotation({ file, line, message }) {
  const location = line === undefined ? "" : `,line=${line}`;
  return `::error file=${escapeProperty(file)}${location},title=${RULE}::${escapeData(message)}`;
}

function defaultRun(command, args, env) {
  return spawnSync(command, args, { encoding: "utf8", env });
}

/** The repository's visibility: the event's value, else one API read. */
function resolveVisibility(env, run) {
  const fromEvent = (env.INPUT_VISIBILITY ?? "").trim().toLowerCase();
  if (fromEvent !== "" || !env.GITHUB_REPOSITORY) return fromEvent;
  const result = run(
    "gh",
    ["api", `repos/${env.GITHUB_REPOSITORY}`, "--jq", ".visibility"],
    { ...env, GH_TOKEN: env.INPUT_TOKEN ?? env.GH_TOKEN },
  );
  return result.status === 0 ? result.stdout.trim().toLowerCase() : "";
}

/**
 * The runner-policy file at the pull request's base commit, so a pull request
 * cannot exempt itself: from the local object when fetched, else the contents
 * API. Undefined (read the checkout) when there is no base commit.
 */
function readBasePolicy(env, run, root) {
  const base = (env["INPUT_BASE-SHA"] ?? "").trim();
  if (base === "") return undefined;
  const local = run("git", ["-C", root, "cat-file", "-t", base], env);
  if (local.status === 0) {
    const tree = run(
      "git",
      ["-C", root, "ls-tree", base, "--", EXCEPTIONS_FILE],
      env,
    );
    if (tree.status === 0 && tree.stdout.trim() === "") return null;
    const shown = run(
      "git",
      ["-C", root, "show", `${base}:${EXCEPTIONS_FILE}`],
      env,
    );
    if (shown.status === 0) return shown.stdout;
  }
  const fetched = run(
    "gh",
    [
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${env.GITHUB_REPOSITORY}/contents/${EXCEPTIONS_FILE}?ref=${base}`,
    ],
    { ...env, GH_TOKEN: env.INPUT_TOKEN ?? env.GH_TOKEN },
  );
  if (fetched.status === 0) return fetched.stdout;
  if (/HTTP 404/u.test(fetched.stderr ?? "")) return null;
  throw new Error(
    `${EXCEPTIONS_FILE} could not be read at the base commit ${base}`,
  );
}

function main(env = process.env, { run = defaultRun, log = console.log } = {}) {
  const root = env.INPUT_ROOT || process.cwd();
  const visibility = resolveVisibility(env, run);
  if (visibility === "public") {
    log(
      `${RULE}: skipped, the repository is public and GitHub-hosted minutes are free.`,
    );
    return 0;
  }
  if (!ENFORCED_VISIBILITIES.has(visibility)) {
    log(
      `::error title=${RULE}::repository visibility '${escapeData(visibility)}' is not public, private or internal; neither the event nor an API read of repos/${escapeData(env.GITHUB_REPOSITORY ?? "")} gave one.`,
    );
    return 2;
  }
  let policyText;
  try {
    policyText = readBasePolicy(env, run, root);
  } catch (error) {
    log(`::error title=${RULE}::${escapeData(error.message)}`);
    return 2;
  }
  const { findings, checkedWorkflows } = checkHostedRunners({
    root,
    policyText,
  });
  for (const finding of findings) log(formatErrorAnnotation(finding));
  if (findings.length > 0) {
    log(
      `${RULE}: ${findings.length} finding(s) across ${checkedWorkflows} workflow(s) in a ${visibility} repository.`,
    );
    return 1;
  }
  log(
    `${RULE}: ${checkedWorkflows} workflow(s) route every audited job to a self-hosted label or an approved runner switch.`,
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = Object.freeze({
  checkHostedRunners,
  formatErrorAnnotation,
  hostedLabel,
  main,
});
