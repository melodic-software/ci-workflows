"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { basename, join } = require("node:path");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const STANDARDS_POLICY_PATH = "components/runner-policy/policy.json";
const DOWNLOAD_STANDARDS = join(
  __dirname,
  "..",
  "actions",
  "download-standards",
  "checkout.sh",
);
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ORDER_SOURCE =
  'standards components/runner-policy/README.md, "Contract revision lockstep"';
const ACCESS_RANK = { none: 0, read: 1, write: 2 };

class SurfaceCheckError extends Error {
  constructor(message) {
    super(message);
    this.name = "SurfaceCheckError";
  }
}

/**
 * The contract's text and a label for it, read from standards and failing
 * with a named error.
 */
function readPolicy() {
  let checkout;
  try {
    checkout = execFileSync("bash", [DOWNLOAD_STANDARDS], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim();
  } catch (error) {
    throw new SurfaceCheckError(
      `runner-policy contract missing: melodic-software/standards could not be checked out, so nothing was compared; rerun this job: ${error.message}`,
    );
  }
  const file = join(checkout, STANDARDS_POLICY_PATH);
  if (!fs.existsSync(file)) {
    throw new SurfaceCheckError(
      `runner-policy contract missing: melodic-software/standards at ${basename(checkout)} has no ${STANDARDS_POLICY_PATH}.`,
    );
  }
  return {
    text: fs.readFileSync(file, "utf8"),
    source: `melodic-software/standards ${STANDARDS_POLICY_PATH} at ${basename(checkout)}`,
  };
}

/** Parse the contract, failing with a named error the author can act on. */
function loadContracts({ text, source }) {
  let policy;
  try {
    policy = JSON.parse(text);
  } catch (error) {
    throw new SurfaceCheckError(
      `runner-policy contract unparsable: ${source}: ${error.message}.`,
    );
  }
  const contracts = policy?.approvedReusableWorkflowContracts;
  if (
    contracts === null ||
    typeof contracts !== "object" ||
    Array.isArray(contracts)
  ) {
    throw new SurfaceCheckError(
      `runner-policy contract unparsable: ${source} has no approvedReusableWorkflowContracts object.`,
    );
  }
  return contracts;
}

/**
 * The reusable's caller surface, or null when the document declares no
 * `workflow_call` trigger.
 */
function workflowCallSurface(document) {
  const on = document?.on;
  const listed =
    on === "workflow_call" ||
    (Array.isArray(on) && on.includes("workflow_call"));
  const mapped =
    !listed && on !== null && typeof on === "object" && "workflow_call" in on;
  if (!listed && !mapped) return null;
  const call = mapped ? on.workflow_call : null;
  const entries = (block, includeType = false) =>
    new Map(
      Object.entries(block && typeof block === "object" ? block : {}).map(
        ([name, spec]) => [
          name,
          includeType
            ? {
                required: spec?.required === true,
                type: typeof spec?.type === "string" ? spec.type : null,
              }
            : { required: spec?.required === true },
        ],
      ),
    );
  return {
    inputs: entries(call?.inputs, true),
    secrets: entries(call?.secrets),
    permissions: requestedPermissions(document),
  };
}

/** `permissions` is a scope map, or `read-all` / `write-all`, which grant every scope. */
const grants = (permissions, scope, access) =>
  (ACCESS_RANK[
    { "read-all": "read", "write-all": "write" }[permissions] ??
      permissions?.[scope]
  ] ?? 0) >= ACCESS_RANK[access];

/**
 * The highest access per scope in any `permissions` block of the workflow.
 * GitHub refuses the run when any block, the workflow's own included, exceeds
 * the caller's grant:
 * https://github.com/actions/runner/blob/main/src/Sdk/WorkflowParser/Conversion/PermissionsHelper.cs
 * `read-all` and `write-all` stay one scope that no contract lists, so they fail.
 */
function requestedPermissions(document) {
  const requested = {};
  for (const node of [document, ...Object.values(document.jobs ?? {})]) {
    const declared = node?.permissions ?? {};
    const block =
      typeof declared === "string" ? { [declared]: "write" } : declared;
    for (const [scope, access] of Object.entries(block)) {
      if (!grants(requested, scope, access)) requested[scope] = access;
    }
  }
  return requested;
}

/**
 * Compare one reusable's surface before and after the change against its
 * contract entry. Returns blocking findings and advisory warnings.
 */
function compareSurface({ key, base, head, contract }) {
  const empty = { inputs: new Map(), secrets: new Map() };
  const before = base ?? empty;
  const after = head ?? empty;
  const allowedInputs = new Set(contract.allowedInputs ?? []);
  const inputListed = (name) => allowedInputs.has(name);
  const { allowedSecrets } = contract;
  const maps = Array.isArray(allowedSecrets)
    ? allowedSecrets
    : [allowedSecrets ?? {}];
  const listedBy = {
    input: { any: inputListed, every: inputListed },
    secret: {
      any: (name) => maps.some((map) => Object.hasOwn(map ?? {}, name)),
      every: (name) => maps.every((map) => Object.hasOwn(map ?? {}, name)),
    },
  };
  const findings = [];
  const warnings = [];
  for (const [kind, field] of [
    ["input", "inputs"],
    ["secret", "secrets"],
  ]) {
    for (const name of before[field].keys()) {
      if (after[field].has(name) || !listedBy[kind].any(name)) continue;
      findings.push(
        `${key}: ${kind} '${name}' was removed or renamed, but the standards runner-policy contract still lists it, so callers may still pass it and GitHub would refuse their call. Contract first: remove '${name}' from every caller, then from this path's contract in standards components/runner-policy/policy.json, let that standards change merge, then remove it from the reusable (${ORDER_SOURCE}).`,
      );
    }
    for (const [name, spec] of after[field]) {
      const prior = before[field].get(name);
      if (
        kind === "input" &&
        prior &&
        prior.type !== null &&
        spec.type !== null &&
        prior.type !== spec.type &&
        listedBy.input.any(name)
      ) {
        findings.push(
          `${key}: input '${name}' changed type from '${prior.type}' to '${spec.type}', but the standards runner-policy contract still lists it, so callers passing '${prior.type}' may fail. Treat a type change as a rename: add a new optional input, migrate callers and standards components/runner-policy/policy.json, then remove '${name}' (${ORDER_SOURCE}).`,
        );
      }
      if (spec.required && !prior?.required) {
        if (!listedBy[kind].every(name)) {
          findings.push(
            `${key}: required ${kind} '${name}' was added, but the standards runner-policy contract does not list it${kind === "secret" ? " in every secret map" : ""}, so no caller may pass it and every call would fail. Expand first: add '${name}' to this path's contract in standards components/runner-policy/policy.json, let that standards change merge and callers pass it, then make it required here; or add it as optional (${ORDER_SOURCE}).`,
          );
        }
        continue;
      }
      if (!prior && !spec.required && !listedBy[kind].any(name)) {
        warnings.push(
          `${key}: optional ${kind} '${name}' was added, but the standards runner-policy contract does not list it${kind === "secret" ? " in any secret map" : ""} yet, so governed callers cannot pass it until it is added to this path's contract in standards components/runner-policy/policy.json (${ORDER_SOURCE}).`,
        );
      }
    }
  }
  return { findings, warnings };
}

/** Findings for each permission the change adds or raises that a caller may not grant. */
function comparePermissions({ key, path, base, head, contract }) {
  const raised = Object.entries(head?.permissions ?? {}).filter(
    ([scope, access]) => !grants(base?.permissions, scope, access),
  );
  if (raised.length === 0) return [];
  const isNew = base === null;
  const calls = callsTo(path, key);
  return raised.flatMap(([scope, access]) => {
    const grant = `'${scope}: ${access}'`;
    return [
      contractGap({ contract, scope, access, grant, isNew }),
      ...calls
        .filter(({ permissions }) => !grants(permissions, scope, access))
        .map(
          (call) =>
            `job '${call.job}' in ${call.path} calls this workflow without granting it, so GitHub would refuse to start ${call.path}. Add ${grant} to that job's permissions; if standards syncs ${call.path}, change it there and let the sync merge first.`,
        ),
    ]
      .filter((reason) => reason !== null)
      .map(
        (reason) =>
          `${key}: permission ${grant} was added or raised, but ${reason}`,
      );
  });
}

/**
 * Why the contract does not bind every caller to grant the permission, or null.
 * A caller may follow any one of its maps, so all of them must list it. A new
 * reusable whose contract lists no permissions has no caller on main to break.
 */
function contractGap({ contract, scope, access, grant, isNew }) {
  const { allowedCallerPermissions: allowed, minimumCallerPermissions: floor } =
    contract ?? {};
  if (!contract || (isNew && !allowed && !floor)) return null;
  if (
    grants(floor, scope, access) ||
    [allowed ?? {}].flat().every((map) => grants(map, scope, access))
  ) {
    return null;
  }
  return `the standards runner-policy contract does not list it${allowed ? " in every allowedCallerPermissions map" : ""}, so GitHub would refuse to start any caller that does not grant it. ${contractRemedy({ grant, access, allowed, isNew })}`;
}

function contractRemedy({ grant, access, allowed, isNew }) {
  const contract =
    "this path's contract in standards components/runner-policy/policy.json";
  const merge = "let that standards change merge";
  const field =
    allowed || access === "write"
      ? "allowedCallerPermissions"
      : "minimumCallerPermissions";
  if (isNew) {
    return `Contract first: add ${grant} to ${allowed ? `every ${field} map` : field} in ${contract}, ${merge}, then rerun this check (${ORDER_SOURCE}, step 4).`;
  }
  if (allowed) {
    return `Contract first: in ${contract}, list a map with ${grant} beside the old ${field} map and set ${field}Until, ${merge}, grant ${grant} in every caller, remove the old map and the date, then rerun this check (${ORDER_SOURCE}, step 3).`;
  }
  return access === "read"
    ? `Callers first: grant ${grant} in every caller, add it to ${field} in ${contract}, ${merge}, then rerun this check (${ORDER_SOURCE}).`
    : `Contract first: add an ${field} map with ${grant} to ${contract}, ${merge}, grant exactly that map in every caller, then rerun this check and merge (${ORDER_SOURCE}, step 3).`;
}

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function readAt(revision, path) {
  try {
    return git(["show", `${revision}:${path}`]);
  } catch {
    return null;
  }
}

function parseAt(revision, path, label) {
  const source = readAt(revision, path);
  if (source === null) return null;
  try {
    return parseWorkflow(source);
  } catch (error) {
    throw new SurfaceCheckError(
      `${path} at the ${label} could not be parsed: ${error.message}`,
    );
  }
}

/** Every job at the head that calls the reusable, with the permissions it grants. */
function callsTo(path, key) {
  const references = [`$/${path}`, `./${path}`, `${key}@main`];
  return git(["ls-tree", "--name-only", "HEAD", ".github/workflows/"])
    .split("\n")
    .filter((file) => WORKFLOW_PATH.test(file))
    .flatMap((file) => {
      const document = parseAt("HEAD", file, "head");
      return Object.entries(document?.jobs ?? {})
        .filter(([, job]) => references.includes(job?.uses))
        .map(([job, { permissions }]) => ({
          path: file,
          job,
          permissions: permissions ?? document.permissions,
        }));
    });
}

function run({ baseRef, repository }) {
  const policy = readPolicy();
  const contracts = loadContracts(policy);
  const mergeBase = git(["merge-base", baseRef, "HEAD"]).trim();
  const changed = git([
    "diff",
    "--name-only",
    "--no-renames",
    mergeBase,
    "HEAD",
    "--",
    ".github/workflows/",
  ])
    .split("\n")
    .filter((path) => WORKFLOW_PATH.test(path));
  const findings = [];
  const warnings = [];
  const notices = [];
  for (const path of changed) {
    const base = workflowCallSurface(parseAt(mergeBase, path, "base"));
    const head = workflowCallSurface(parseAt("HEAD", path, "head"));
    if (base === null && head === null) continue;
    const key = `${repository}/${path}`;
    const contract = contracts[key];
    findings.push(...comparePermissions({ key, path, base, head, contract }));
    if (!contract) {
      notices.push(
        `${key}: no runner-policy contract entry, so no governed caller depends on its surface.`,
      );
      continue;
    }
    const comparison = compareSurface({ key, base, head, contract });
    findings.push(...comparison.findings);
    warnings.push(...comparison.warnings);
  }
  return { changed, findings, warnings, notices, source: policy.source };
}

function main(argv) {
  const [baseRef, repository = process.env.GITHUB_REPOSITORY] = argv;
  if (!baseRef || !repository) {
    console.error(
      "usage: check-workflow-call-surface.cjs <base-ref> [repository]",
    );
    return 2;
  }
  let result;
  try {
    result = run({ baseRef, repository });
  } catch (error) {
    if (!(error instanceof SurfaceCheckError)) throw error;
    console.log(`::error::${error.message}`);
    return 1;
  }
  for (const notice of result.notices) console.log(`::notice::${notice}`);
  for (const warning of result.warnings) console.log(`::warning::${warning}`);
  for (const finding of result.findings) console.log(`::error::${finding}`);
  console.log(
    `Checked ${result.changed.length} changed workflow file(s) against ${result.source}: ${result.findings.length} violation(s), ${result.warnings.length} warning(s).`,
  );
  return result.findings.length === 0 ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = Object.freeze({
  main,
});
