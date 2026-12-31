import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { COMMAND_MODULE_SPECS } from "#actions/run-automation-core/command-modules.ts";
import workflowYaml from "#scripts/workflow-yaml";

import { findModulePaths, findPathConstants } from "./review-contract-code-paths.mjs";
import { findRepositoryPaths } from "./review-contract-shell-paths.mjs";

const SCRIPTS_DIR = ".github/scripts";
const CORE_ACTION = ".github/actions/run-automation-core";
const SCRIPT_ACTION = ".github/actions/run-automation-script";
const SCRIPT_DISPATCHER = `${SCRIPT_ACTION}/dispatch.mjs`;
const ACTIONS_SHARED_BY_EVERY_LANE = new Set([CORE_ACTION, SCRIPT_ACTION]);
const WORKFLOWS_AFTER_THE_VERDICT = new Set([".github/workflows/merge-pull-request.yml"]);
const COMMANDS_OF_THE_ACTION_ITSELF = new Set(["ensure-provider-cli", "ensure-check-tools"]);
const BATCH_COMMAND = "batch";
const STAGE_PAYLOAD_PREFIX = "stage-workflow-payload:";
const STAGE_PAYLOAD_SCRIPT = `${SCRIPTS_DIR}/stage-workflow-payload.mjs`;
const REACHED_BY_THE_COMMAND_OF_EACH_STEP = [];
const PACKAGES_OF_THE_LOCK_FILE = [];
const COMPUTED_LOADS = new Map([
  [`${CORE_ACTION}/cli.ts`, REACHED_BY_THE_COMMAND_OF_EACH_STEP],
  [`${SCRIPTS_DIR}/load-standards-module.cjs`, [`${SCRIPTS_DIR}/standards-engines`]],
  [
    ".github/actions/report-lane-outcome/classify.cjs",
    ["packages/automation-core/src/shared/agent-execution/execution-classifier.mts"],
  ],
  [".github/actions/scan-upload/scan.cjs", [".github/actions/scan-upload/leak-scan.mjs"]],
  [
    "packages/automation-core/src/shared/agent-execution/middleware/structured-output-validator.ts",
    PACKAGES_OF_THE_LOCK_FILE,
  ],
]);
const CHECK_TOOLS_MANIFEST = `${CORE_ACTION}/check-tools-manifest.json`;
const listFilesOfCheckTools = (name) => (rootDir) =>
  JSON.parse(fs.readFileSync(path.join(rootDir, CHECK_TOOLS_MANIFEST), "utf8"))
    .tools.map((tool) => `.github/actions/${tool}/${name}`)
    .filter((file) => isFile(path.join(rootDir, file)));
const STATIC_ANALYSIS_TOOLS = ".github/actions/check-static-analysis/tools";
const CHECK_TOOL_LOCKS = `${CORE_ACTION}/check-tools`;
const listCheckToolLocks = (rootDir) =>
  fs
    .globSync(`${CHECK_TOOL_LOCKS}/*/*`, { cwd: rootDir })
    .map((file) => file.split(path.sep).join("/"))
    .sort();
const COMPUTED_SHELL_PATHS = new Map([
  [
    `${CORE_ACTION}/install-check-tools.sh`,
    new Map([
      ["/$tool/action.yml", listFilesOfCheckTools("action.yml")],
      ["/$tool", listCheckToolLocks],
      ["/$tool/requirements.txt", listCheckToolLocks],
      [
        "/check-static-analysis/tools/$file",
        ["ast-grep", "biome", "complexipy", "gdscript", "knip", "tombi", "ty", "yamllint"].map(
          (tool) => `${STATIC_ANALYSIS_TOOLS}/${tool}.mjs`,
        ),
      ],
    ]),
  ],
  [
    `${SCRIPT_ACTION}/dispatch-bash.sh`,
    new Map([["/../../scripts/$AUTOMATION_SCRIPT", REACHED_BY_THE_COMMAND_OF_EACH_STEP]]),
  ],
]);
const COMPUTED_CODE_PATHS = new Map([
  [
    `${STATIC_ANALYSIS_TOOLS}/pinned-tool.mjs`,
    [".github/actions/install-golangci-lint/action.yml", ".github/actions/ruff/action.yml"],
  ],
]);
const MODULES_WITH_KNOWN_LOCATION_USES = new Set([
  ".github/actions/report-lane-outcome/classify.cjs",
  `${SCRIPTS_DIR}/review-contract-code-paths.mjs`,
]);
const SCRIPTS_THAT_RUN_FROM_A_COPY = new Set([".github/actions/install-agent-packages/dotnet.sh"]);

const TEST_FILE_RE = /(?:\.test\.|(?:^|[-/])test-helpers\.|[-.]fixtures?\.)[^/]+$/u;
const CODE_FILE_RE = /\.(?:cjs|js|mjs|mts|ts)$/u;
const SHELL_FILE_RE = /\.sh$/u;
const YAML_FILE_RE = /\.ya?ml$/u;
const LINE_COMMENT_RE = /^\s*(?:\/\/|\*|\/\*).*$/gmu;
const IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s+|\b(?:import|require)\(\s*)["']((?:\.\.?\/|#)[^"'\n]+)["']/gu;
const COMPUTED_IMPORT_RE = /\b(?!createRequire\b)(?:import|require|\w+Require)\(\s*(?!["'\s)])/u;
const MODULE_URL_RE = /new URL\(\s*["'](\.\.?\/[^"']+)["'],\s*import\.meta\.url\s*,?\s*\)/gu;
const NAMED_IMPORT_RE = /\bimport\s*\{([^}]*)\}\s*from\s*["']((?:\.\.?\/|#)[^"'\n]+)["']/gu;
const PARENT_PATH_RE = /[\w}"')]\/((?:\.\.\/)+[\w./-]*\w\.\w+)/gu;
const VARIABLE_SCRIPT_RE =
  /(?:\$\{?(\w+)\}?|[)}])"?\/([\w$*{-][\w$*{}./-]*\.(?:sh|cjs|mjs|js|ts|mts|py))\b/gu;
const TEMPORARY_DIRECTORY_RE = /(?<![\w$-])(\w+)="?(?:\$\(mktemp -d\b|\$\{?RUNNER_TEMP\b)/gu;
const REPOSITORY_USE_RE = /^(?:\$|\.)\/(\.github\/(?:actions|workflows)\/[\w./-]+)$/u;
const EMBEDDED_COMMAND_RE = /\\*"command\\*":\s*\\*"([^"\\]*)\\*"/gu;
const DISPATCH_LOADER_RE = /^const (\w+) = \(\) => import\("([^"]+)"\);$/gmu;
const DISPATCH_OPERATION_RE = /^ {2}"([^"]+)": async \(runtime\) =>\s*\(await (\w+)\(\)\)\./gmu;

const isFile = (abs) => fs.existsSync(abs) && fs.statSync(abs).isFile();
const isDirectory = (abs) => fs.existsSync(abs) && fs.statSync(abs).isDirectory();
const toRepoPath = (rootDir, abs) => path.relative(rootDir, abs).split(path.sep).join("/");

function unresolved(fromRel, reference) {
  return new Error(`Unresolved review contract reference in ${fromRel}: ${reference}`);
}

export function listContractDirectory(rootDir, relDir, { recursive = true } = {}) {
  const absDir = path.join(rootDir, relDir);
  if (!isDirectory(absDir)) {
    throw new Error(`Missing review capability contract directory: ${relDir}`);
  }
  return fs.readdirSync(absDir, { withFileTypes: true }).flatMap((entry) => {
    const child = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      return recursive && entry.name !== "node_modules"
        ? listContractDirectory(rootDir, child)
        : [];
    }
    return entry.isFile() && !TEST_FILE_RE.test(child) ? [child] : [];
  });
}

function listActionFiles(rootDir, actionDir) {
  return listContractDirectory(rootDir, actionDir, {
    recursive: !ACTIONS_SHARED_BY_EVERY_LANE.has(actionDir),
  });
}

export function readScriptOperationModules(rootDir) {
  const source = fs.readFileSync(path.join(rootDir, SCRIPT_DISPATCHER), "utf8");
  const loaders = new Map(
    [...source.matchAll(DISPATCH_LOADER_RE)].map(([, name, specifier]) => [
      name,
      path.posix.join(SCRIPT_ACTION, specifier),
    ]),
  );
  return new Map(
    [...source.matchAll(DISPATCH_OPERATION_RE)].map(([, operation, loader]) => {
      if (!loaders.has(loader)) throw unresolved(SCRIPT_DISPATCHER, loader);
      return [operation, loaders.get(loader)];
    }),
  );
}

function resolveScriptReference(rootDir, fromRel, script) {
  if (typeof script !== "string" || script.includes("${{")) {
    throw unresolved(fromRel, `script ${script}`);
  }
  if (script.startsWith(STAGE_PAYLOAD_PREFIX)) return STAGE_PAYLOAD_SCRIPT;
  if (!script.includes(":")) return `${SCRIPTS_DIR}/${script}`;
  const module = readScriptOperationModules(rootDir).get(script);
  if (module === undefined) throw unresolved(fromRel, `script ${script}`);
  return module;
}

function resolveCommandModules(fromRel, step) {
  const command = step.with?.command;
  const names =
    command === BATCH_COMMAND
      ? [...JSON.stringify(step.with).matchAll(EMBEDDED_COMMAND_RE)]
          .map((match) => match[1])
          .filter((name) => name !== BATCH_COMMAND)
      : [command];
  if (names.length === 0) throw unresolved(fromRel, "batch without literal commands");
  return names
    .filter((name) => !COMMANDS_OF_THE_ACTION_ITSELF.has(name))
    .map((name) => {
      if (typeof name !== "string" || !Object.hasOwn(COMMAND_MODULE_SPECS, name)) {
        throw unresolved(fromRel, `command ${name}`);
      }
      return path.posix.join(CORE_ACTION, COMMAND_MODULE_SPECS[name].specifier);
    });
}

function resolveUses(rootDir, fromRel, step) {
  const target = REPOSITORY_USE_RE.exec(step.uses)?.[1];
  if (target === undefined) {
    if (/^[$.]/u.test(step.uses)) throw unresolved(fromRel, step.uses);
    return [];
  }
  if (YAML_FILE_RE.test(target)) return WORKFLOWS_AFTER_THE_VERDICT.has(target) ? [] : [target];
  const files = listActionFiles(rootDir, target);
  if (target === SCRIPT_ACTION) {
    files.push(resolveScriptReference(rootDir, fromRel, step.with?.script));
  } else if (target === CORE_ACTION) {
    files.push(...resolveCommandModules(fromRel, step));
  }
  return files;
}

function resolveKnownShellPath(rootDir, fromRel, { suffix, directories }) {
  if (suffix.includes("$")) {
    const targets = COMPUTED_SHELL_PATHS.get(fromRel)?.get(suffix);
    if (targets === undefined) throw unresolved(fromRel, suffix);
    return typeof targets === "function" ? targets(rootDir) : targets;
  }
  const located = directories
    .map((directory) => path.posix.join(directory, suffix))
    .filter((candidate) => !candidate.startsWith(".."))
    .flatMap((candidate) =>
      candidate.includes("*") ? fs.globSync(candidate, { cwd: rootDir }) : [candidate],
    )
    .map((candidate) => path.join(rootDir, candidate))
    .filter((abs) => fs.existsSync(abs));
  if (located.length === 0) throw unresolved(fromRel, suffix);
  return located.flatMap((abs) => resolveLocatedPath(rootDir, fromRel, abs, suffix));
}

function resolveOtherShellPaths(rootDir, fromRel, text) {
  const ancestors = [];
  for (let dir = path.posix.dirname(fromRel); dir !== "."; dir = path.posix.dirname(dir)) {
    ancestors.push(dir);
  }
  const temporary = new Set([...text.matchAll(TEMPORARY_DIRECTORY_RE)].map(([, name]) => name));
  const scripts = [...text.matchAll(VARIABLE_SCRIPT_RE)]
    .filter(([, name]) => name !== "RUNNER_TEMP" && !temporary.has(name))
    .map(([, , reference]) => reference);
  const parents = [...text.matchAll(PARENT_PATH_RE)].map(([, reference]) => reference);
  return [...parents, ...scripts].map((reference) => {
    const target = ancestors
      .map((dir) => path.posix.join(dir, reference))
      .find((candidate) => !candidate.startsWith("..") && isFile(path.join(rootDir, candidate)));
    if (target === undefined) throw unresolved(fromRel, reference);
    return target;
  });
}

function separateData(files, filesReadAsData) {
  const isData = (file) => YAML_FILE_RE.test(file);
  for (const file of files.filter(isData)) filesReadAsData.add(file);
  return files.filter((file) => !isData(file));
}

function resolveShellPaths(rootDir, fromRel, text, filesReadAsData) {
  const { references, endlessVariable, movedFile, otherText } = findRepositoryPaths(fromRel, text, {
    GITHUB_ACTION_PATH: path.posix.dirname(fromRel),
  });
  if (endlessVariable !== undefined) throw unresolved(fromRel, `variable ${endlessVariable}`);
  if (movedFile !== undefined && !SCRIPTS_THAT_RUN_FROM_A_COPY.has(fromRel)) {
    throw unresolved(fromRel, movedFile);
  }
  const files = [
    ...references.flatMap((reference) => resolveKnownShellPath(rootDir, fromRel, reference)),
    ...resolveOtherShellPaths(rootDir, fromRel, otherText),
  ];
  return separateData(files, filesReadAsData);
}

function resolveYamlReferences(rootDir, fromRel, source, filesReadAsData) {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (typeof node.uses === "string") found.push(...resolveUses(rootDir, fromRel, node));
    if (typeof node.run === "string") {
      found.push(...resolveShellPaths(rootDir, fromRel, node.run, filesReadAsData));
    }
    Object.values(node).forEach(visit);
  };
  visit(workflowYaml.parseWorkflowDocument(source));
  return found;
}

function resolveLocatedPath(rootDir, fromRel, abs, reference) {
  const target = toRepoPath(rootDir, abs);
  if (isFile(abs)) return [target];
  if (!isDirectory(abs)) throw unresolved(fromRel, reference);
  const holdsTheFileItself = target === "" || fromRel.startsWith(`${target}/`);
  return holdsTheFileItself ? [] : listContractDirectory(rootDir, target);
}

function resolveComputedLoads(rootDir, fromRel, source) {
  if (COMPUTED_LOADS.has(fromRel)) {
    return COMPUTED_LOADS.get(fromRel).flatMap((target) =>
      resolveLocatedPath(rootDir, fromRel, path.join(rootDir, target), target),
    );
  }
  const computed = COMPUTED_IMPORT_RE.exec(source);
  if (computed) {
    throw unresolved(fromRel, source.slice(computed.index, computed.index + 60).split("\n")[0]);
  }
  return [];
}

function resolveImports(rootDir, fromRel, source) {
  const operationOfEachStepPicksTheScript = fromRel === SCRIPT_DISPATCHER;
  if (operationOfEachStepPicksTheScript) return [];
  const { resolve } = createRequire(path.join(rootDir, fromRel));
  return [...source.matchAll(IMPORT_RE)].map(([, specifier]) => {
    try {
      return toRepoPath(rootDir, resolve(specifier));
    } catch {
      throw unresolved(fromRel, specifier);
    }
  });
}

function readImportedPathConstants(rootDir, fromRel, source) {
  const { resolve } = createRequire(path.join(rootDir, fromRel));
  const imported = new Map();
  for (const [, list, specifier] of source.matchAll(NAMED_IMPORT_RE)) {
    const file = resolve(specifier);
    if (!CODE_FILE_RE.test(file)) continue;
    const exporter = fs.readFileSync(file, "utf8").replaceAll(LINE_COMMENT_RE, "");
    const constants = findPathConstants(path.dirname(file), exporter);
    for (const item of list.split(",")) {
      const [name, alias = name] = item.trim().split(/\s+as\s+/u);
      if (constants.has(name)) imported.set(alias, constants.get(name));
    }
  }
  return imported;
}

function resolveModuleRelativePaths(rootDir, fromRel, source, filesReadAsData) {
  const moduleDir = path.dirname(path.join(rootDir, fromRel));
  const urls = [...source.matchAll(MODULE_URL_RE)].flatMap(([, reference]) =>
    resolveLocatedPath(rootDir, fromRel, path.resolve(moduleDir, reference), reference),
  );
  const imported = readImportedPathConstants(rootDir, fromRel, source);
  const { paths, unfollowed } = findModulePaths(
    source,
    findPathConstants(moduleDir, source, imported),
  );
  if (unfollowed !== undefined && !MODULES_WITH_KNOWN_LOCATION_USES.has(fromRel)) {
    throw unresolved(fromRel, unfollowed);
  }
  const built = paths.flatMap(({ reference, target, isComplete }) => {
    if (isComplete) return resolveLocatedPath(rootDir, fromRel, target, reference);
    const listed = COMPUTED_CODE_PATHS.get(fromRel);
    if (listed !== undefined) return listed;
    const files = isDirectory(target)
      ? resolveLocatedPath(rootDir, fromRel, target, reference)
      : [];
    if (files.length === 0) throw unresolved(fromRel, reference);
    return files;
  });
  return [...urls, ...separateData(built, filesReadAsData)];
}

function resolveCodeReferences(rootDir, fromRel, rawSource, filesReadAsData) {
  const source = rawSource.replaceAll(LINE_COMMENT_RE, "");
  return [
    ...resolveComputedLoads(rootDir, fromRel, source),
    ...resolveImports(rootDir, fromRel, source),
    ...resolveModuleRelativePaths(rootDir, fromRel, source, filesReadAsData),
  ];
}

function resolveReferences(rootDir, rel, filesReadAsData) {
  const read = () => fs.readFileSync(path.join(rootDir, rel), "utf8");
  if (YAML_FILE_RE.test(rel)) return resolveYamlReferences(rootDir, rel, read(), filesReadAsData);
  if (SHELL_FILE_RE.test(rel)) return resolveShellPaths(rootDir, rel, read(), filesReadAsData);
  if (CODE_FILE_RE.test(rel) && !rel.startsWith("vendor/")) {
    return resolveCodeReferences(rootDir, rel, read(), filesReadAsData);
  }
  return [];
}

export function collectReferencedFiles(rootDir, seeds) {
  const root = fs.realpathSync(rootDir);
  const collected = new Set();
  const filesReadAsData = new Set();
  const queue = [...seeds];
  while (queue.length > 0) {
    const rel = queue.pop();
    if (collected.has(rel)) continue;
    if (rel.startsWith("..") || TEST_FILE_RE.test(rel) || !isFile(path.join(root, rel))) {
      throw new Error(`Missing review capability contract file: ${rel}`);
    }
    collected.add(rel);
    queue.push(...resolveReferences(root, rel, filesReadAsData));
  }
  return new Set([...collected, ...filesReadAsData]);
}
