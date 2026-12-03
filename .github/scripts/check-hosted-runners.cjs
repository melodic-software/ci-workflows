"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const RULE = "private-hosted-runner";
// https://docs.github.com/en/actions/reference/runners/github-hosted-runners
// https://docs.github.com/en/actions/reference/runners/larger-runners
const HOSTED_LABEL = /^(?:ubuntu|windows|macos|xcode)-/iu;
const EXPRESSION = /^\$\{\{\s*(.*?)\s*\}\}$/u;
const WORKFLOWS_DIRECTORY = ".github/workflows";
const EXCEPTIONS_FILE = ".github/runner-policy.json";
const SELF_REPOSITORY = "melodic-software/ci-workflows";
const SELF_ROOT = path.join(__dirname, "..", "..");
const ENFORCED_VISIBILITIES = new Set(["private", "internal"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Blank a single leading `---`, which `parseWorkflow` rejects, keeping line numbers. */
function stripLeadingDocumentStart(source) {
  const lines = source.replace(/^﻿/u, "").split(/\r?\n/u);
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

/** Values an `inputs.<name>` reference can take when no caller supplies it. */
function declaredInputValues(document, name) {
  const on = isPlainObject(document?.on) ? document.on : {};
  let declared = false;
  const values = [];
  for (const trigger of ["workflow_call", "workflow_dispatch"]) {
    const spec = isPlainObject(on[trigger]?.inputs)
      ? on[trigger].inputs[name]
      : undefined;
    if (!isPlainObject(spec)) continue;
    declared = true;
    if (spec.default !== undefined && spec.default !== null)
      values.push(spec.default);
    if (Array.isArray(spec.options)) values.push(...spec.options);
  }
  return declared ? values : null;
}

/**
 * Resolve one `runs-on`-shaped value to the label sets it can select. A label
 * set of null is a runner group with no labels; an entry in `unresolved` is an
 * expression this offline audit cannot evaluate.
 */
function resolveTargets(value, scope) {
  const result = { labelSets: [], unresolved: [] };
  const merge = (other) => {
    result.labelSets.push(...other.labelSets);
    result.unresolved.push(...other.unresolved);
  };
  const expand = (text) => {
    const match =
      typeof text === "string" ? EXPRESSION.exec(text.trim()) : null;
    if (!match) {
      if (typeof text === "string" && text.includes("${{")) return null;
      return [text];
    }
    return scope.lookup(match[1]);
  };

  if (typeof value === "string") {
    if (!value.includes("${{")) {
      result.labelSets.push([value]);
      return result;
    }
    const candidates = expand(value);
    if (candidates === null) result.unresolved.push(value);
    else
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.includes("${{"))
          result.unresolved.push(candidate);
        else merge(resolveTargets(candidate, scope));
      }
    return result;
  }
  if (Array.isArray(value)) {
    let sets = [[]];
    for (const entry of value) {
      const candidates = expand(entry);
      if (candidates === null) {
        result.unresolved.push(String(entry));
        return result;
      }
      const flat = candidates.flatMap((candidate) =>
        Array.isArray(candidate) ? [candidate] : [[candidate]],
      );
      sets = sets.flatMap((set) =>
        flat.map((candidate) => [...set, ...candidate.map(String)]),
      );
    }
    result.labelSets.push(...sets);
    return result;
  }
  if (isPlainObject(value)) {
    if (value.labels === undefined || value.labels === null)
      result.labelSets.push(null);
    else
      merge(
        resolveTargets(
          Array.isArray(value.labels) ? value.labels : [value.labels],
          scope,
        ),
      );
    return result;
  }
  if (value !== undefined && value !== null)
    result.labelSets.push([String(value)]);
  return result;
}

/** The GitHub-hosted label a label set selects, or null for a self-hosted or group target. */
function hostedLabel(labelSet) {
  if (labelSet === null) return null;
  if (labelSet.some((label) => label.trim().toLowerCase() === "self-hosted"))
    return null;
  return labelSet.find((label) => HOSTED_LABEL.test(label.trim())) ?? null;
}

function makeScope({ document, job, supplied, parent }) {
  const matrix = isPlainObject(job?.strategy) ? job.strategy.matrix : undefined;
  return {
    lookup(expression) {
      const input = /^inputs\.([A-Za-z_][\w-]*)$/u.exec(expression);
      if (input) {
        if (supplied && Object.hasOwn(supplied, input[1])) {
          const value = supplied[input[1]];
          if (typeof value === "string" && value.includes("${{")) {
            const outer = resolveTargets(value, parent);
            if (outer.unresolved.length > 0) return null;
            return outer.labelSets.map((set) =>
              set === null ? { group: true } : set,
            );
          }
          return [value];
        }
        return declaredInputValues(document, input[1]);
      }
      const key = /^matrix\.([A-Za-z_][\w-]*)$/u.exec(expression);
      if (key && isPlainObject(matrix)) {
        const values = [];
        if (Object.hasOwn(matrix, key[1])) {
          if (!Array.isArray(matrix[key[1]])) return null;
          values.push(...matrix[key[1]]);
        }
        for (const entry of Array.isArray(matrix.include)
          ? matrix.include
          : []) {
          if (isPlainObject(entry) && Object.hasOwn(entry, key[1]))
            values.push(entry[key[1]]);
        }
        return values.length > 0 ? values : null;
      }
      return null;
    },
  };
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
  if (typeof job?.uses === "string") {
    const callee = calleePath(job.uses, root, selfRoot);
    if (callee === null) {
      const runner = isPlainObject(job.with) ? job.with.runner : undefined;
      const label = typeof runner === "string" ? hostedLabel([runner]) : null;
      return label
        ? [`passes GitHub-hosted runner '${label}' to ${job.uses}`]
        : [];
    }
    const key = `${callee.root}::${callee.file}`;
    if (seen.has(key)) return [];
    let calleeDocument;
    try {
      calleeDocument = readWorkflow(callee.root, callee.file).document;
    } catch (error) {
      return [
        `called workflow ${job.uses} could not be read (${error.message})`,
      ];
    }
    const supplied = isPlainObject(job.with) ? job.with : {};
    const problems = [];
    for (const [calleeJobId, calleeJob] of Object.entries(
      calleeDocument?.jobs ?? {},
    )) {
      if (callee.local && exceptions.has(`${callee.file}#${calleeJobId}`))
        continue;
      const calleeScope = makeScope({
        document: calleeDocument,
        job: calleeJob,
        supplied,
        parent: scope,
      });
      for (const problem of jobProblems({
        root: callee.root,
        selfRoot,
        job: calleeJob,
        scope: calleeScope,
        exceptions: callee.local ? exceptions : new Set(),
        seen: new Set([...seen, key]),
      })) {
        problems.push(`${job.uses} job '${calleeJobId}': ${problem}`);
      }
    }
    return problems;
  }
  if (job?.["runs-on"] === undefined) return [];
  const targets = resolveTargets(job["runs-on"], scope);
  const problems = targets.unresolved.map(
    (text) =>
      `runs-on '${text}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
  );
  for (const label of new Set(
    targets.labelSets.map(hostedLabel).filter(Boolean),
  )) {
    problems.push(`runs on GitHub-hosted runner '${label}'`);
  }
  return problems;
}

function readExceptions(root) {
  const file = path.join(root, EXCEPTIONS_FILE);
  if (!fs.existsSync(file)) return new Set();
  const policy = JSON.parse(fs.readFileSync(file, "utf8"));
  return new Set(
    isPlainObject(policy?.exceptions) ? Object.keys(policy.exceptions) : [],
  );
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
 * audited through its local callers, with the inputs they pass.
 */
function checkHostedRunners({ root, selfRoot = SELF_ROOT }) {
  const findings = [];
  const directory = path.join(root, WORKFLOWS_DIRECTORY);
  if (!fs.existsSync(directory)) return { findings, checkedWorkflows: 0 };
  let exceptions;
  try {
    exceptions = readExceptions(root);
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
    const triggers = isPlainObject(on)
      ? Object.keys(on)
      : Array.isArray(on)
        ? on
        : [on];
    if (triggers.length === 1 && triggers[0] === "workflow_call") continue;
    for (const [jobId, job] of Object.entries(
      isPlainObject(document?.jobs) ? document.jobs : {},
    )) {
      const key = `${file}#${jobId}`;
      if (exceptions.has(key)) continue;
      const scope = makeScope({
        document,
        job,
        supplied: undefined,
        parent: undefined,
      });
      for (const problem of jobProblems({
        root,
        selfRoot,
        job,
        scope,
        exceptions,
        seen: new Set(),
      })) {
        findings.push({
          file,
          line: jobLine(source, jobId),
          message: `job '${jobId}' ${problem}. A private repository pays for GitHub-hosted minutes: route the job to a self-hosted runner, or record a reviewed exception for '${key}' in ${EXCEPTIONS_FILE}.`,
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

function main(env = process.env) {
  const root = env.INPUT_ROOT || process.cwd();
  const visibility = (env.INPUT_VISIBILITY ?? "").trim().toLowerCase();
  if (visibility === "public") {
    console.log(
      `${RULE}: skipped, the repository is public and GitHub-hosted minutes are free.`,
    );
    return 0;
  }
  if (!ENFORCED_VISIBILITIES.has(visibility)) {
    console.log(
      `::error title=${RULE}::repository visibility '${escapeData(visibility)}' is not public, private or internal; pass the event's github.event.repository.visibility.`,
    );
    return 2;
  }
  const { findings, checkedWorkflows } = checkHostedRunners({ root });
  for (const finding of findings) console.log(formatErrorAnnotation(finding));
  if (findings.length > 0) {
    console.log(
      `${RULE}: ${findings.length} finding(s) across ${checkedWorkflows} workflow(s) in a ${visibility} repository.`,
    );
    return 1;
  }
  console.log(
    `${RULE}: ${checkedWorkflows} workflow(s) run no job on a GitHub-hosted runner.`,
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
