"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { flattenSteps } = require("./workflow-steps.cjs");
const { grants } = require("./workflow-permissions.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const LOCAL_ACTION = /^\$\/\.github\/actions\/([^/@]+)$/u;
const SCRIPT_ACTION = "run-automation-script";
const TOKEN_INPUTS = ["github-token", "token"];
const SOURCE_FILE = /\.(?:cjs|mjs|js|ts)$/u;
const TEST_FILE = /\.(?:test|fixture)\.|fixtures?\.c?js$/u;

const LANES_APP_PERMISSIONS = Object.freeze({
  actions: "read",
  contents: "write",
  issues: "write",
  "pull-requests": "write",
});

const READ_SCOPES = [
  [/\brest\.checks\??\.(?:get|list)/u, ["checks"]],
  [/\brepos\/\S*\/(?:check-runs|check-suites)\b/u, ["checks"]],
  [/\brest\.pulls\??\.(?:get|list)/u, ["pull-requests"]],
  [/\brepos\/\S*\/pulls(?:[/?`"]|$)/mu, ["pull-requests"]],
  [/\brest\.actions\??\.(?:get|list|download)/u, ["actions"]],
  [/\brepos\/\S*\/actions\/(?:runs|workflows|artifacts)\b/u, ["actions"]],
  [/\brest\.issues\??\.(?:get|list)/u, ["issues", "pull-requests"]],
];

const readScopes = (source) =>
  READ_SCOPES.filter(([call]) => call.test(source)).map(([, scopes]) => scopes);

const readAction = (name) =>
  parseWorkflow(fs.readFileSync(path.join(ACTIONS_DIR, name, "action.yml"), "utf8"));

const actionSource = (name) => {
  const visited = new Set();
  return fs
    .readdirSync(path.join(ACTIONS_DIR, name))
    .filter((file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file))
    .map((file) => collectModuleTreeSource(path.join(ACTIONS_DIR, name, file), visited))
    .join("\n");
};

function definingFile(file, exported) {
  const source = fs.readFileSync(file, "utf8");
  for (const [, names, from] of source.matchAll(/export \{([^}]+)\} from "(\.[^"]+)"/gu)) {
    if (names.split(",").some((name) => name.trim() === exported)) {
      return definingFile(path.resolve(path.dirname(file), from), exported);
    }
  }
  return file;
}

const RELATIVE_IMPORT = /(?:from|require\()\s*["'](\.[^"']+)["']/gu;

function resolveRelativeSource(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.mjs`, `${base}.cjs`, `${base}.js`, `${base}.ts`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectModuleTreeSource(entryFile, visited = new Set()) {
  const resolved = path.resolve(entryFile);
  if (visited.has(resolved) || !SOURCE_FILE.test(resolved) || TEST_FILE.test(resolved)) {
    return "";
  }
  visited.add(resolved);
  const source = fs.readFileSync(resolved, "utf8");
  const imported = [...source.matchAll(RELATIVE_IMPORT)]
    .map(([, specifier]) => resolveRelativeSource(resolved, specifier))
    .filter(Boolean)
    .map((child) => collectModuleTreeSource(child, visited));
  return [source, ...imported].join("\n");
}

function operationSource(operation) {
  const directory = path.join(ACTIONS_DIR, SCRIPT_ACTION);
  const dispatch = fs.readFileSync(path.join(directory, "dispatch.mjs"), "utf8");
  const call = new RegExp(
    `"${operation}": async \\(runtime\\) =>\\s*\\(await (\\w+)\\(\\)\\)\\.(\\w+)`,
    "u",
  );
  const [, loader, exported] = call.exec(dispatch) ?? [];
  const [, module] =
    new RegExp(`const ${loader} = \\(\\) => import\\("([^"]+)"\\)`, "u").exec(dispatch) ?? [];
  if (!module) throw new Error(`dispatch.mjs has no module for the operation '${operation}'`);
  return collectModuleTreeSource(definingFile(path.resolve(directory, module), exported));
}

const localAction = (step) => LOCAL_ACTION.exec(step.uses ?? "")?.[1];

function tokenOf(step) {
  const action = localAction(step);
  const declared = action ? (readAction(action).inputs ?? {}) : {};
  const input = TOKEN_INPUTS.find((name) => Object.hasOwn(declared, name));
  return String(step.with?.[input] ?? declared[input]?.default ?? "");
}

function readsOfStep(step, token) {
  const action = localAction(step);
  if (!action) return [];
  if (action === SCRIPT_ACTION) {
    const operation = String(step.with?.script ?? "");
    const isBash = step.with?.runner === "bash" || operation === "";
    return isBash
      ? []
      : [{ reader: operation, token, scopes: readScopes(operationSource(operation)) }];
  }
  const nested = flattenSteps(readAction(action).runs?.steps).flatMap((inner) =>
    readsOfStep(inner, tokenOf(inner).includes("inputs.") ? token : tokenOf(inner)),
  );
  return [{ reader: action, token, scopes: readScopes(actionSource(action)) }, ...nested];
}

function permissionsOf(token, job) {
  if (token.includes("steps.mint.outputs.token")) return LANES_APP_PERMISSIONS;
  return /^\$\{\{ *github\.token *\}\}$/u.test(token) ? job.permissions : null;
}

function uncoveredReads(jobId, job) {
  return flattenSteps(job.steps).flatMap((step) =>
    readsOfStep(step, tokenOf(step)).flatMap(({ reader, token, scopes }) => {
      const permissions = permissionsOf(token, job);
      if (permissions === null) return [];
      return scopes
        .filter((allowed) => !allowed.some((scope) => grants(permissions, scope, "read")))
        .map((allowed) => `${jobId} / ${step.name}: ${reader} needs ${allowed.join(" or ")}: read`);
    }),
  );
}

module.exports = Object.freeze({ uncoveredReads });
