"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { flattenSteps } = require("./workflow-steps.cjs");
const { grants } = require("./workflow-permissions.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTIONS_DIR = path.join(__dirname, "..", "actions");
const LOCAL_ACTION = /^\$\/\.github\/actions\/([^@]+)$/u;
const OPERATION_ACTION = "run-github-operation";
const TOKEN_INPUTS = ["github-token", "token"];
const SOURCE_FILE = /\.(?:[cm]?js|[cm]?ts)$/u;
const TEST_FILE = /\.(?:test|fixture)\.|fixtures?\.c?js$/u;
const PACKAGE_CACHE = new Map();
const FILE_CACHE = new Map();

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
  [/\bclosedByPullRequestsReferences\b/u, ["pull-requests"]],
  [/\bclosingIssuesReferences\b/u, ["issues"]],
];

const readScopes = (source) => {
  const seen = new Set();
  const matched = [];
  for (const [call, scopes] of READ_SCOPES) {
    const key = scopes.join(" or ");
    if (!seen.has(key) && call.test(source)) {
      seen.add(key);
      matched.push(scopes);
    }
  }
  return matched;
};

const readAction = (name) =>
  parseWorkflow(fs.readFileSync(path.join(ACTIONS_DIR, name, "action.yml"), "utf8"));

const INLINE_PATH_JOIN =
  /(?:require|import)\(\s*path\.join\(\s*(?:process\.env\.ACTION_PATH|__dirname)\s*,([^)]+)\)\s*\)/gu;
const QUOTED_LITERAL = /["']([^"']+)["']/gu;

const actionSource = (name) => {
  const actionDir = path.join(ACTIONS_DIR, name);
  const visited = new Set();
  const files = fs
    .readdirSync(actionDir)
    .filter((file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file))
    .map((file) => collectModuleTreeSource(path.join(actionDir, file), visited));
  const inline = flattenSteps(readAction(name).runs?.steps).flatMap((step) => {
    const script = typeof step.with?.script === "string" ? step.with.script : "";
    if (!script) return [];
    const loaded = [...script.matchAll(INLINE_PATH_JOIN)].map(([, args]) => {
      const segments = [...args.matchAll(QUOTED_LITERAL)].map(([, seg]) => seg);
      const target = resolveLocalSource(path.join(actionDir, "action.yml"), path.join(...segments));
      return collectModuleTreeSource(target, visited);
    });
    return [script, ...loaded];
  });
  return [...files, ...inline].join("\n");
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

const TYPE_ONLY_STMT = /^\s*(?:import|export)\s+type\b[^;]*;\s*$/gmu;
const JSDOC_BLOCK = /\/\*\*[\s\S]*?\*\//gu;
const LOCAL_IMPORT = /(?:from\s+|(?:require|import)\(\s*)["'](\.[^"']+|#[^"']+)["']/gu;

function resolveExistingFile(base) {
  const tsSwap = base
    .replace(/\.js$/u, ".ts")
    .replace(/\.mjs$/u, ".mts")
    .replace(/\.cjs$/u, ".cts");
  const candidates = [
    base,
    ...(tsSwap === base ? [] : [tsSwap]),
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.js`,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    path.join(base, "index.ts"),
    path.join(base, "index.mjs"),
    path.join(base, "index.js"),
    path.join(base, "index.cjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function nearestPackage(fromFile) {
  let dir = path.dirname(path.resolve(fromFile));
  while (true) {
    if (PACKAGE_CACHE.has(dir)) return PACKAGE_CACHE.get(dir);
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const entry = { dir, imports: JSON.parse(fs.readFileSync(pkgPath, "utf8")).imports ?? {} };
      PACKAGE_CACHE.set(dir, entry);
      return entry;
    }
    if (dir === REPO_ROOT || path.dirname(dir) === dir) return { dir: REPO_ROOT, imports: {} };
    dir = path.dirname(dir);
  }
}

function resolvePackageImport(fromFile, specifier) {
  const { dir, imports } = nearestPackage(fromFile);
  if (typeof imports[specifier] === "string") {
    return resolveExistingFile(path.resolve(dir, imports[specifier]));
  }
  for (const [pattern, target] of Object.entries(imports)) {
    if (typeof target !== "string" || !pattern.includes("*")) continue;
    const [prefix, suffix] = pattern.split("*");
    const [targetPrefix, targetSuffix] = target.split("*");
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
      return resolveExistingFile(
        path.resolve(dir, `${targetPrefix}${wildcard}${targetSuffix ?? ""}`),
      );
    }
  }
  return null;
}

function resolveLocalSource(fromFile, specifier) {
  const resolved = specifier.startsWith("#")
    ? resolvePackageImport(fromFile, specifier)
    : resolveExistingFile(path.resolve(path.dirname(fromFile), specifier));
  if (!resolved) {
    throw new Error(
      `lane-token-scopes: unresolved local import '${specifier}' in ${path.relative(REPO_ROOT, fromFile)}`,
    );
  }
  return resolved;
}

function extractLocalImports(source) {
  const runtimeSource = source
    .replace(JSDOC_BLOCK, (block) => (block.includes("@import") ? "" : block))
    .replace(TYPE_ONLY_STMT, "");
  return [...runtimeSource.matchAll(LOCAL_IMPORT)].map(([, specifier]) => specifier);
}

function readModuleInfo(resolved) {
  if (FILE_CACHE.has(resolved)) return FILE_CACHE.get(resolved);
  const source = fs.readFileSync(resolved, "utf8");
  const children = extractLocalImports(source).map((specifier) =>
    resolveLocalSource(resolved, specifier),
  );
  const info = { source, children };
  FILE_CACHE.set(resolved, info);
  return info;
}

function collectModuleTreeSource(entryFile, visited = new Set()) {
  const resolved = path.resolve(entryFile);
  if (visited.has(resolved) || !SOURCE_FILE.test(resolved) || TEST_FILE.test(resolved)) {
    return "";
  }
  visited.add(resolved);
  const { source, children } = readModuleInfo(resolved);
  const imported = children.map((child) => collectModuleTreeSource(child, visited));
  return [source, ...imported].join("\n");
}

function operationSource(operation) {
  const directory = path.join(ACTIONS_DIR, OPERATION_ACTION);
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
  if (action === OPERATION_ACTION) {
    const operation = String(step.with?.operation ?? "");
    return [{ reader: operation, token, scopes: readScopes(operationSource(operation)) }];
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
      if (scopes.length === 0 || token === "") return [];
      const permissions = permissionsOf(token, job);
      if (permissions === null) {
        return [`${jobId} / ${step.name}: ${reader} uses unrecognized token '${token}'`];
      }
      return scopes
        .filter((allowed) => !allowed.some((scope) => grants(permissions, scope, "read")))
        .map((allowed) => `${jobId} / ${step.name}: ${reader} needs ${allowed.join(" or ")}: read`);
    }),
  );
}

module.exports = Object.freeze({ extractLocalImports, resolveLocalSource, uncoveredReads });
