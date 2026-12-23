"use strict";

/** Which current callers of this repository's workflows and actions a change would break. */

const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { parseWorkflowDocument } = require("./workflow-yaml.cjs");

const RANK = { none: 0, read: 1, write: 2 };
/** What a job gets when nothing declares `permissions`, with the read-only default token. */
const DEFAULT_GRANT = { contents: "read", packages: "read" };
const CHECKED_AT_ITS_CALLER = "write-all";
const DEFINITIONS =
  /^\.github\/(?:workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/u;
const TEMPLATES = /^components\/(?!.*\/fixtures\/).+\.ya?ml$/u;
const NEXT_STEP =
  "How to fix a caller break: keep the old way working in this pull request and merge that first. Then update the callers (change a file that standards syncs in its standards component, and let the sync merge). Remove the old way last, in a later pull request. Where standards components/runner-policy/policy.json is named as a caller, a private repository may be the one that uses it: change that repository too, then take the name out of approvedActionContracts, and rerun this check.";

class CallerReadError extends Error {}

/** A runner reads a workflow command at the start of any line, so messages stay on one. */
const oneLine = (text) => String(text).trim().replaceAll(/\s+/gu, " ");

const command = (file, args, options = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });

/** Run `action` up to three times, so one dropped connection does not stop a merge. */
function reading(what, action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt < 3) continue;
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

function parseBlob(sha, label) {
  if (!documents.has(sha)) {
    documents.set(
      sha,
      reading(label, () => parse(blobs.get(sha))),
    );
  }
  return documents.get(sha);
}

/**
 * The workflow and action files of a commit, parsed: Map of path to document.
 * With `mentions`, only the files whose text has it.
 */
function readTree(source) {
  const { directory, revision, repository, mentions = "" } = source;
  const pattern = source.pattern ?? DEFINITIONS;
  const files = new Map();
  const listing = command("git", ["-C", directory, "ls-tree", "-rz", revision]);
  for (const entry of listing.split("\0").filter(Boolean)) {
    const [meta, path] = entry.split("\t");
    const [, type, sha] = meta.split(" ");
    if (type !== "blob" || !pattern.test(path)) continue;
    if (!readBlob(directory, sha).includes(mentions)) continue;
    files.set(path, parseBlob(sha, `${repository} ${path}`));
  }
  return files;
}

const lower = (block) =>
  new Map(
    Object.entries(block ?? {}).map(([name, spec]) => [
      name.toLowerCase(),
      spec ?? {},
    ]),
  );
const triggers = (document) => {
  const on = document?.on ?? [];
  return typeof on === "string"
    ? [on]
    : Array.isArray(on)
      ? on
      : Object.keys(on);
};
const isCallable = (document) => triggers(document).includes("workflow_call");
const isExpression = (value) =>
  typeof value === "string" && value.includes("${{");
const flatSteps = (steps) =>
  (steps ?? []).flatMap((step) =>
    step?.parallel ? flatSteps(step.parallel) : [step ?? {}],
  );

/** `permissions` as scopes; the shorthands keep one entry that only a shorthand grants. */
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

/** Names passed that are not declared, and required ones that are not passed. */
const mismatches = (kind, passed, declared) => [
  ...[...passed.keys()]
    .filter((name) => !declared.has(name))
    .map((name) => `it does not accept ${kind} '${name}'`),
  ...[...declared]
    .filter(([name, spec]) => spec.required && !passed.has(name))
    .map(([name]) => `it requires ${kind} '${name}'`),
];

/** The outputs of step or job `id` that `scope` reads, by lower-case name. */
function outputsRead(scope, context, id) {
  if (!id) return new Set();
  const pattern = new RegExp(
    `\\b${context}(?:\\.${id}|\\['${id}'\\])\\.outputs(?:\\.|\\[')([\\w-]+)`,
    "giu",
  );
  const matches = JSON.stringify(scope).matchAll(pattern);
  return new Set([...matches].map(([, name]) => name.toLowerCase()));
}

/** Each job or step with a `uses:`, what it grants, and the outputs read from it. */
function callsIn(document) {
  const steps = (scope, list) =>
    flatSteps(list).map((call) => ({
      call,
      used: outputsRead(scope, "steps", call.id),
    }));
  const inherited = isCallable(document)
    ? CHECKED_AT_ITS_CALLER
    : DEFAULT_GRANT;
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

/** One side of the change, and what the callers find wrong with it. */
class Surface {
  constructor({ files, before, repository }) {
    this.files = files;
    this.before = before;
    this.prefix = `${repository}/`;
  }

  /** The file a `uses:` runs from this repository's main, or null. */
  target(uses, own) {
    let path = null;
    if (uses?.startsWith(this.prefix) && uses.endsWith("@main")) {
      path = uses.slice(this.prefix.length, -"@main".length);
    } else if (own)
      path = /^[$.]\/(\.github\/.+)$/u.exec(uses ?? "")?.[1] ?? null;
    if (path === null || /\.ya?ml$/u.test(path)) return path;
    return `${path}/action.yml`;
  }

  /** `scope: access` pairs that a call of the workflow asks for beyond `grant`. */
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

  /** Why a value does not fit an input: a literal of another type, or a type that changed. */
  misfit(target, name, value) {
    const typeIn = (files) =>
      lower(files.get(target)?.on?.workflow_call?.inputs).get(name)?.type;
    const type = typeIn(this.files);
    if (!["boolean", "number"].includes(type) || typeof value === type) {
      return [];
    }
    if (!isExpression(value)) return [`input '${name}' must be a ${type}`];
    const prior = typeIn(this.before);
    return prior === undefined || prior === type
      ? []
      : [`input '${name}' is now a ${type}`];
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
      ...[...passed].flatMap(([name, value]) =>
        this.misfit(target, name, value),
      ),
      ...(call.secrets === "inherit"
        ? []
        : mismatches("secret", lower(call.secrets), secrets)),
      ...missing(surface),
      ...this.excess(target, grant).map(
        (scope) =>
          `it asks for permission '${scope}', which the calling job does not grant`,
      ),
    ];
  }

  /** Check names a job reports: its own, or one per job of the workflow it calls. */
  checkNames(id, job, own) {
    const name = job?.name ?? id;
    const target = this.target(job?.uses, own);
    if (target === null) return [name];
    return Object.entries(this.files.get(target)?.jobs ?? {})
      .flatMap(([inner, called]) => this.checkNames(inner, called, true))
      .map((inner) => `${name} / ${inner}`);
  }

  /** What a repository's rules require and no longer get. */
  unmetRules({ files, own, rules = [] }) {
    const names = new Set(
      [...files.values()].flatMap((document) =>
        Object.entries(document?.jobs ?? {}).flatMap(([id, job]) =>
          this.checkNames(id, job, own),
        ),
      ),
    );
    return rules.flatMap(({ context, workflow, event }) => {
      if (context) {
        return names.has(context)
          ? []
          : [`required check '${context}' is no longer reported`];
      }
      const on = triggers(this.files.get(workflow));
      return on.includes(event) || on.includes(`${event}_target`)
        ? []
        : [
            `${workflow}: a ruleset requires it, but it no longer runs on ${event}`,
          ];
    });
  }

  /** Every problem of a caller, as `[problem, where]`. */
  problemsOf(caller) {
    const ofCalls = [...caller.files].flatMap(([path, document]) =>
      callsIn(document).flatMap((details) => {
        const target = this.target(details.call.uses, caller.own);
        if (target === null) return [];
        return this.problemsOfCall(target, details).map((problem) => [
          `${target}: ${problem}`,
          `${caller.repository} ${path}`,
        ]);
      }),
    );
    const ofRules = this.unmetRules(caller);
    return [
      ...ofCalls,
      ...ofRules.map((problem) => [problem, caller.repository]),
    ];
  }

  /** Map of every problem to the callers that have it. */
  problems(callers) {
    const found = new Map();
    for (const [problem, where] of callers.flatMap((caller) =>
      this.problemsOf(caller),
    )) {
      found.set(problem, (found.get(problem) ?? new Set()).add(where));
    }
    return found;
  }
}

/**
 * One message for each problem that callers have after the change and not before.
 * This repository is the caller marked `own`, read at each side of the change.
 */
function newBreaks({ before, after, callers, repository }) {
  const evaluate = (files) =>
    new Surface({ files, before, repository }).problems(
      callers.map((caller) => (caller.own ? { ...caller, files } : caller)),
    );
  const old = evaluate(before);
  return [...evaluate(after)].flatMap(([problem, where]) => {
    const broken = [...where].filter(
      (caller) => !old.get(problem)?.has(caller),
    );
    return broken.length === 0
      ? []
      : [
          oneLine(
            `${problem}; this would break ${broken.length} caller(s) on main: ${broken.join(", ")}`,
          ),
        ];
  });
}

const api = (path) =>
  JSON.parse(command("gh", ["api", "--paginate", "--slurp", path])).flat();

/**
 * The required checks and required workflows of a repository's default branch.
 * With a merge queue, a required workflow must run there too, or the queue waits for it.
 */
function readRules({ full_name: name, default_branch: branch }, sourceId) {
  const rules = reading(`the rules of ${name}`, () =>
    api(`repos/${name}/rules/branches/${encodeURIComponent(branch)}`),
  );
  const events = rules.some(({ type }) => type === "merge_queue")
    ? ["pull_request", "merge_group"]
    : ["pull_request"];
  return rules.flatMap(({ parameters }) => [
    ...(parameters?.required_status_checks ?? []).map(({ context }) => ({
      context,
    })),
    ...(parameters?.workflows ?? [])
      .filter((workflow) => workflow.repository_id === sourceId)
      .flatMap(({ path }) =>
        events.map((event) => ({ workflow: path, event })),
      ),
  ]);
}

/** Clone the workflow and action files of a public repository, without credentials. */
function cloneCaller(name, root) {
  return reading(name, () => {
    const directory = mkdtempSync(join(root, "caller-"));
    const git = (...args) =>
      command("git", ["-c", "credential.helper=", ...args], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    git(
      ...["clone", "--quiet", "--depth=1", "--no-tags", "--sparse"],
      ...["--filter=blob:none", "--", `https://github.com/${name}.git`],
      directory,
    );
    git("-C", directory, "sparse-checkout", "set", ".github");
    return directory;
  });
}

/**
 * The action calls that standards lists, as one caller. It stands for the private
 * repositories, whose own files must not be read into this public log.
 */
function listedCaller(repository, actionContracts) {
  const steps = Object.entries(actionContracts).flatMap(
    ([action, { allowedInputs = [], allowedOutputs = [] }], index) => {
      const read = allowedOutputs.map(
        (name) => `\${{ steps.call-${index}.outputs.${name} }}`,
      );
      return [
        {
          id: `call-${index}`,
          uses: `${action}@main`,
          with: Object.fromEntries(allowedInputs.map((name) => [name, ""])),
        },
        { run: read.join(" ") },
      ];
    },
  );
  const list = "components/runner-policy/policy.json";
  return {
    repository,
    files: new Map([[list, { jobs: { calls: { steps } } }]]),
  };
}

function readCallers({ repository, standards, actionContracts }) {
  const [owner] = repository.split("/");
  const listed = reading(`the public repositories of ${owner}`, () => {
    const all = api(`orgs/${owner}/repos?type=public&per_page=100`);
    if (all.length === 0) throw new Error("the list is empty");
    return all;
  }).filter((entry) => entry.visibility === "public" && !entry.archived);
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
      listedCaller(templates.repository, actionContracts),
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
  newBreaks,
  readCallers,
  readTree,
});
