"use strict";

const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { FIRST_PARTY_WORKFLOW_REFS, sharedWorkflowPath } = require("#automation-core/code-hosting");
const { parseWorkflowDocument } = require("./workflow-yaml.cjs");

const ACTION_REF = `@${FIRST_PARTY_WORKFLOW_REFS.branch}`;
const RANK = { none: 0, read: 1, write: 2 };
const DEFAULT_GRANT = { contents: "read", packages: "read" };
const CHECKED_AT_ITS_CALLER = "write-all";
const DEFINITIONS = /^\.github\/(?:workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/u;
const TEMPLATES = /^components\/(?!.*\/fixtures\/).+\.ya?ml$/u;
const WORKFLOW_CONTRACTS_POLICY = "components/workflow-contracts/policy.json";
const NEXT_STEP =
  "How to fix a caller break: keep the old way working in this pull request and merge that first. Then update the callers (change a file that standards syncs in its standards component, and let the sync merge). Remove the old way last, in a later pull request. Where the workflow contracts of standards (policy.json) are named as a caller, a private repository may be the one that uses it: change that repository too, then take the name out of approvedActionContracts, and rerun this check.";

class CallerReadError extends Error {}

const oneLine = (text) => String(text).trim().replaceAll(/\s+/gu, " ");

const command = (file, args, options = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });

function reading(what, action, { redactErrors = false } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt < 3) continue;
      if (redactErrors) {
        throw new CallerReadError(
          "caller check could not read a private caller source, so this change is not proven safe for private callers; rerun this job",
        );
      }
      throw new CallerReadError(
        `caller check could not read ${what}, so this change is not proven safe for the callers; rerun this job, and if it fails again repair that source: ${oneLine(error.stderr || error.message)}`,
      );
    }
  }
}

const blobs = new Map();
const documents = new Map();

function readBlob(directory, sha) {
  if (!blobs.has(sha)) {
    blobs.set(sha, command("git", ["-C", directory, "cat-file", "blob", sha]));
  }
  return blobs.get(sha);
}

function parse(input) {
  try {
    return parseWorkflowDocument(input);
  } catch {
    const stdio = ["pipe", "pipe", "pipe"];
    return JSON.parse(command("yq", ["-p=yaml", "-o=json"], { input, stdio }));
  }
}

function parseBlob(sha, label, options = {}) {
  if (!documents.has(sha)) {
    documents.set(
      sha,
      reading(label, () => parse(blobs.get(sha)), options),
    );
  }
  return documents.get(sha);
}

function readTree(source) {
  const { directory, revision, repository, mentions = "", redactErrors = false } = source;
  const pattern = source.pattern ?? DEFINITIONS;
  const files = new Map();
  const listing = command("git", ["-C", directory, "ls-tree", "-rz", revision]);
  for (const entry of listing.split("\0").filter(Boolean)) {
    const [meta, path] = entry.split("\t");
    const [, type, sha] = meta.split(" ");
    if (type !== "blob" || !pattern.test(path)) continue;
    if (!readBlob(directory, sha).includes(mentions)) continue;
    files.set(path, parseBlob(sha, `${repository} ${path}`, { redactErrors }));
  }
  return files;
}

const lower = (block) =>
  new Map(Object.entries(block ?? {}).map(([name, spec]) => [name.toLowerCase(), spec ?? {}]));
const triggers = (document) => {
  const on = document?.on ?? [];
  return typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on);
};
const isCallable = (document) => triggers(document).includes("workflow_call");
const isExpression = (value) => typeof value === "string" && value.includes("${{");
const flatSteps = (steps) =>
  (steps ?? []).flatMap((step) => (step?.parallel ? flatSteps(step.parallel) : [step ?? {}]));

const scopesOf = (permissions) =>
  typeof permissions === "string"
    ? { [permissions]: permissions === "write-all" ? "write" : "read" }
    : (permissions ?? {});
function grants(grant, scope, access) {
  const all = { "read-all": "read", "write-all": "write" }[grant];
  return (RANK[all ?? grant?.[scope]] ?? 0) >= RANK[access];
}

const withDefaultsOptional = (inputs) =>
  new Map(
    [...lower(inputs)].map(([name, spec]) => [
      name,
      { required: spec.required && spec.default === undefined },
    ]),
  );

const mismatches = (kind, passed, declared) => [
  ...[...passed.keys()]
    .filter((name) => !declared.has(name))
    .map((name) => `it does not accept ${kind} '${name}'`),
  ...[...declared]
    .filter(([name, spec]) => spec.required && !passed.has(name))
    .map(([name]) => `it requires ${kind} '${name}'`),
];

function outputsRead(scope, context, id) {
  if (!id) return new Set();
  const pattern = new RegExp(
    `\\b${context}(?:\\.${id}|\\['${id}'\\])\\.outputs(?:\\.|\\[')([\\w-]+)`,
    "giu",
  );
  const matches = JSON.stringify(scope).matchAll(pattern);
  return new Set([...matches].map(([, name]) => name.toLowerCase()));
}

function callsIn(document) {
  const steps = (doc, list) =>
    flatSteps(list).map((call) => ({ call, step: true, used: outputsRead(doc, "steps", call.id) }));
  const inherited = isCallable(document) ? CHECKED_AT_ITS_CALLER : DEFAULT_GRANT;
  return Object.entries(document?.jobs ?? {})
    .flatMap(([id, job]) => [
      {
        call: job ?? {},
        grant: job?.permissions ?? document.permissions ?? inherited,
        used: outputsRead(document, "(?:needs|jobs)", id),
      },
      ...steps(job, job?.steps),
    ])
    .concat(steps(document, document?.runs?.steps))
    .filter(({ call }) => call.uses);
}

class Surface {
  constructor({ files, before, repository }) {
    this.files = files;
    this.before = before;
    this.repository = repository;
  }

  target(uses, own, step = false) {
    if (typeof uses !== "string") return null;
    const local = own && /^[$.]\/(\.github\/.+)$/u.exec(uses)?.[1];
    if (local) return step ? `${local}/action.yml` : local;
    if (!step) return sharedWorkflowPath(uses, this.repository);
    const prefix = `${this.repository}/`;
    if (!uses.startsWith(`${prefix}.github/actions/`) || !uses.endsWith(ACTION_REF)) return null;
    return `${uses.slice(prefix.length, -ACTION_REF.length)}/action.yml`;
  }

  excess(path, grant, depth = 0) {
    const document = this.files.get(path);
    const jobs = Object.values(document?.jobs ?? {});
    const beyond = [document, ...jobs].flatMap((node) =>
      Object.entries(scopesOf(node?.permissions))
        .filter(([scope, access]) => !grants(grant, scope, access))
        .map(([scope, access]) => `${scope}: ${access}`),
    );
    const nested = jobs.flatMap((job) => {
      const target = this.target(job.uses, true);
      if (target === null || depth > 10) return [];
      const passed = job.permissions ?? document.permissions ?? grant;
      return this.excess(target, passed, depth + 1);
    });
    return [...new Set([...beyond, ...nested])];
  }

  misfit(target, name, value) {
    const typeIn = (files) => lower(files.get(target)?.on?.workflow_call?.inputs).get(name)?.type;
    const type = typeIn(this.files);
    if (!["boolean", "number"].includes(type) || typeof value === type) {
      return [];
    }
    if (!isExpression(value)) return [`input '${name}' must be a ${type}`];
    const prior = typeIn(this.before);
    return prior === undefined || prior === type ? [] : [`input '${name}' is now a ${type}`];
  }

  problemsOfCall(target, { call, grant, used }) {
    const document = this.files.get(target);
    if (document === undefined) return ["the file is gone"];
    const missing = (surface) =>
      [...used]
        .filter((name) => !lower(surface?.outputs).has(name))
        .map((name) => `it has no output '${name}'`);
    const passed = lower(call.with);
    if (!target.startsWith(".github/workflows/")) {
      return [
        ...mismatches("input", passed, withDefaultsOptional(document.inputs)),
        ...missing(document),
      ];
    }
    if (!isCallable(document)) {
      return ["it can no longer be called (no workflow_call trigger)"];
    }
    const surface = document.on.workflow_call;
    const secrets = lower(surface?.secrets);
    return [
      ...mismatches("input", passed, lower(surface?.inputs)),
      ...[...passed].flatMap(([name, value]) => this.misfit(target, name, value)),
      ...(call.secrets === "inherit" ? [] : mismatches("secret", lower(call.secrets), secrets)),
      ...missing(surface),
      ...this.excess(target, grant).map(
        (scope) => `it asks for permission '${scope}', which the calling job does not grant`,
      ),
    ];
  }

  checkNames(id, job, own) {
    const name = job?.name ?? id;
    const target = this.target(job?.uses, own);
    if (target === null) return [name];
    return Object.entries(this.files.get(target)?.jobs ?? {})
      .flatMap(([inner, called]) => this.checkNames(inner, called, true))
      .map((inner) => `${name} / ${inner}`);
  }

  unmetRules({ files, own, rules = [] }) {
    const names = new Set(
      [...files.values()].flatMap((document) =>
        Object.entries(document?.jobs ?? {}).flatMap(([id, job]) => this.checkNames(id, job, own)),
      ),
    );
    return rules.flatMap(({ context, workflow, event }) => {
      if (context) {
        return names.has(context) ? [] : [`required check '${context}' is no longer reported`];
      }
      const on = triggers(this.files.get(workflow));
      return on.includes(event) || on.includes(`${event}_target`)
        ? []
        : [`${workflow}: a ruleset requires it, but it no longer runs on ${event}`];
    });
  }

  problemsOf(caller) {
    const ofCalls = [...caller.files].flatMap(([path, document]) =>
      callsIn(document).flatMap((details) => {
        const target = this.target(details.call.uses, caller.own, details.step);
        if (target === null) return [];
        return this.problemsOfCall(target, details).map((problem) => [
          `${target}: ${problem}`,
          `${caller.repository} ${path}`,
        ]);
      }),
    );
    const ofRules = this.unmetRules(caller);
    return [...ofCalls, ...ofRules.map((problem) => [problem, caller.repository])];
  }

  problems(callers) {
    const found = new Map();
    for (const [problem, where] of callers.flatMap((caller) => this.problemsOf(caller))) {
      found.set(problem, (found.get(problem) ?? new Set()).add(where));
    }
    return found;
  }
}

function collectPublicSymbols(files) {
  const symbols = new Set();
  for (const document of files.values()) {
    const surface = document?.on?.workflow_call;
    for (const block of [
      document?.inputs,
      document?.outputs,
      surface?.inputs,
      surface?.outputs,
      surface?.secrets,
    ]) {
      for (const name of Object.keys(block ?? {})) {
        symbols.add(name.toLowerCase());
      }
    }
  }
  return symbols;
}

function redactProblem(problem, publicSymbols = new Set()) {
  const base = problem
    .replace(
      /^required check '.*' is no longer reported$/su,
      "a required check is no longer reported",
    )
    .replace(
      /^.+: a ruleset requires it, but it no longer runs on (.+)$/su,
      "a required workflow no longer runs on $1",
    );
  return base
    .replace(/it does not accept (input|secret) '([^']+)'/gu, (match, kind, name) =>
      publicSymbols.has(name.toLowerCase())
        ? match
        : `a private caller passes an unsupported ${kind}`,
    )
    .replace(/it has no output '([^']+)'/gu, (match, name) =>
      publicSymbols.has(name.toLowerCase())
        ? match
        : "a private caller reads an unsupported output",
    );
}

function newBreaksDetailed({ before, after, callers, repository }) {
  const evaluate = (files) =>
    new Surface({ files, before, repository }).problems(
      callers.map((caller) => (caller.own ? { ...caller, files } : caller)),
    );
  const publicSymbols = new Set([...collectPublicSymbols(before), ...collectPublicSymbols(after)]);
  const old = evaluate(before);
  return [...evaluate(after)].flatMap(([problem, where]) => {
    const brokenCallers = [...where].filter((caller) => !old.get(problem)?.has(caller));
    if (brokenCallers.length === 0) return [];
    return [
      {
        problem: oneLine(problem),
        sanitizedProblem: oneLine(redactProblem(problem, publicSymbols)),
        brokenCallers,
      },
    ];
  });
}

function newBreaks({ before, after, callers, repository, redactCallers = false }) {
  return newBreaksDetailed({ before, after, callers, repository }).map(
    ({ problem, sanitizedProblem, brokenCallers }) =>
      redactCallers
        ? oneLine(
            `${sanitizedProblem}; this would break ${brokenCallers.length} private caller(s) on main`,
          )
        : oneLine(
            `${problem}; this would break ${brokenCallers.length} caller(s) on main: ${brokenCallers.join(", ")}`,
          ),
  );
}

const api = (path) => JSON.parse(command("gh", ["api", "--paginate", "--slurp", path])).flat();

function readRules({ full_name: name, default_branch: branch }, sourceId, options = {}) {
  const rules = reading(
    `the rules of ${name}`,
    () => api(`repos/${name}/rules/branches/${encodeURIComponent(branch)}`),
    options,
  );
  const events = rules.some(({ type }) => type === "merge_queue")
    ? ["pull_request", "merge_group"]
    : ["pull_request"];
  return rules.flatMap(({ parameters }) => [
    ...(parameters?.required_status_checks ?? []).map(({ context }) => ({ context })),
    ...(parameters?.workflows ?? [])
      .filter((workflow) => workflow.repository_id === sourceId)
      .flatMap(({ path }) => events.map((event) => ({ workflow: path, event }))),
  ]);
}

function publicRepositories(owner) {
  return reading(`the public repositories of ${owner}`, () => {
    const all = api(`orgs/${owner}/repos?type=public&per_page=100`);
    if (all.length === 0) throw new Error("the list is empty");
    return all;
  }).filter((entry) => entry.visibility === "public" && !entry.archived);
}

function privateRepositories(owner, options = {}) {
  return reading(
    `the private repositories of ${owner}`,
    () => {
      const active = api(`orgs/${owner}/repos?type=private&per_page=100`).filter(
        (entry) => entry.visibility === "private" && !entry.archived,
      );
      if (active.length === 0) throw new Error("the list is empty");
      return active;
    },
    options,
  );
}

function gitAuthEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!token) return env;
  const existingCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const count = Number.isInteger(existingCount) && existingCount > 0 ? existingCount : 0;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = "http.https://github.com/.extraheader";
  env[`GIT_CONFIG_VALUE_${count}`] = `AUTHORIZATION: basic ${basic}`;
  return env;
}

function cloneCaller(name, root, folders = [".github"], options = {}) {
  const { token = "", redactErrors = false } = options;
  return reading(
    name,
    () => {
      const directory = mkdtempSync(join(root, "caller-"));
      const env = gitAuthEnv(token);
      const git = (...args) => command("git", ["-c", "credential.helper=", ...args], { env });
      git(
        ...["clone", "--quiet", "--depth=1", "--no-tags", "--sparse"],
        ...["--filter=blob:none", "--", `https://github.com/${name}.git`],
        directory,
      );
      git(
        "-C",
        directory,
        "sparse-checkout",
        ...(folders.length > 0 ? ["set", ...folders] : ["disable"]),
      );
      return directory;
    },
    { redactErrors },
  );
}

function selectPrivateRepositories({ owner, repositories, redactErrors }) {
  const discovered = privateRepositories(owner, { redactErrors });
  if (repositories.length === 0) return discovered;
  const byName = new Map(discovered.map((entry) => [entry.full_name.toLowerCase(), entry]));
  return repositories.map((requested) => {
    const found = byName.get(requested.toLowerCase());
    if (found) return found;
    return reading(
      requested,
      () => {
        const entry = JSON.parse(command("gh", ["api", `repos/${requested}`]));
        if (entry.visibility !== "private" || entry.archived) {
          throw new Error("not an active private repository");
        }
        return entry;
      },
      { redactErrors },
    );
  });
}

function readPrivateCallers({ repository, repositories = [], token = "", redactErrors = true }) {
  const [owner] = repository.split("/");
  const source = reading(
    repository,
    () => JSON.parse(command("gh", ["api", `repos/${repository}`])),
    { redactErrors },
  );
  const listed = selectPrivateRepositories({ owner, repositories, redactErrors });
  const root = mkdtempSync(join(tmpdir(), "private-callers-"));
  try {
    const targets = listed.filter(
      (entry) => entry.full_name.toLowerCase() !== repository.toLowerCase(),
    );
    if (targets.length === 0) {
      throw new CallerReadError(
        redactErrors
          ? "caller check could not read a private caller source, so this change is not proven safe for private callers; rerun this job"
          : `caller check found no private callers for ${repository}`,
      );
    }
    return targets.map((entry) => ({
      repository: entry.full_name,
      rules: readRules(entry, source.id, { redactErrors }),
      files: readTree({
        directory: cloneCaller(entry.full_name, root, [".github"], { token, redactErrors }),
        revision: "HEAD",
        repository: entry.full_name,
        mentions: repository,
        redactErrors,
      }),
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function listedCaller(repository, list, actionContracts) {
  const steps = Object.entries(actionContracts).flatMap(
    ([action, { allowedInputs = [], allowedOutputs = [] }], index) => {
      const read = allowedOutputs.map((name) => `\${{ steps.call-${index}.outputs.${name} }}`);
      return [
        {
          id: `call-${index}`,
          uses: `${action}${ACTION_REF}`,
          with: Object.fromEntries(allowedInputs.map((name) => [name, ""])),
        },
        { run: read.join(" ") },
      ];
    },
  );
  return { repository, files: new Map([[list, { jobs: { calls: { steps } } }]]) };
}

function readCallers({ repository, standards, actionContracts }) {
  const [owner] = repository.split("/");
  const listed = publicRepositories(owner);
  const source = listed.find((entry) => entry.full_name === repository);
  if (!source) {
    throw new CallerReadError(
      `caller check found no public repository ${repository}, so it cannot tell which callers use it`,
    );
  }
  const root = mkdtempSync(join(tmpdir(), "callers-"));
  try {
    const templates = {
      repository: `${owner}/standards`,
      files: readTree({
        directory: standards,
        revision: "HEAD",
        repository: `${owner}/standards`,
        pattern: TEMPLATES,
        mentions: repository,
      }),
    };
    return [
      { repository, own: true, rules: readRules(source, source.id) },
      templates,
      listedCaller(templates.repository, WORKFLOW_CONTRACTS_POLICY, actionContracts),
      ...listed
        .filter((entry) => entry.full_name !== repository)
        .map((entry) => ({
          repository: entry.full_name,
          rules: readRules(entry, source.id),
          files: readTree({
            directory: cloneCaller(entry.full_name, root),
            revision: "HEAD",
            repository: entry.full_name,
            mentions: repository,
          }),
        })),
    ];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

module.exports = Object.freeze({
  CallerReadError,
  DEFINITIONS,
  NEXT_STEP,
  WORKFLOW_CONTRACTS_POLICY,
  cloneCaller,
  newBreaks,
  newBreaksDetailed,
  privateRepositories,
  publicRepositories,
  readCallers,
  readPrivateCallers,
  readTree,
});
