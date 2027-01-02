import fs from "node:fs";
import path from "node:path";

import { parseJqCompileFindings, parseJsonLinesFindings } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { repoPrefix, withBaseTree } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { requireOnPath } from "./pinned-tool.mjs";
import { requireStandardsFile } from "./standards-config.mjs";

const JQ = "jq";
const VARIABLE_PATTERN = /\$([A-Za-z_]\w*)/gu;
const VARIABLES_THAT_JQ_DEFINES = new Set(["ENV", "__loc__"]);
const HOLDS_ONLY_DEFINITIONS = "Top-level program not given";
const COMPILE_ERROR_EXIT_CODE = 3;
const HOW_TO_INSTALL_JQ = "install jq from https://jqlang.org/download/ and put it on PATH";

function listGivenVariables(program) {
  const names = new Set([...program.matchAll(VARIABLE_PATTERN)].map(([, name]) => name));
  return [...names.difference(VARIABLES_THAT_JQ_DEFINES)].flatMap((name) => ["--arg", name, ""]);
}

function compileJqFile(cwd, file, env) {
  const { dir, name } = path.posix.parse(file);
  const variables = listGivenVariables(fs.readFileSync(path.join(cwd, file), "utf8"));
  const compile = (...program) =>
    runScanner({
      tool: "jq",
      command: [JQ, "-L", `./${dir}`, ...variables, ...program],
      cwd,
      env,
      input: "",
      findingsExitCodes: [COMPILE_ERROR_EXIT_CODE],
      parse: ({ stderr }) => parseJqCompileFindings(stderr, file),
    });
  const findings = compile("-f", `./${file}`);
  const isModule = findings.some(({ message }) => message.startsWith(HOLDS_ONLY_DEFINITIONS));
  return isModule ? compile("-n", `include ${JSON.stringify(name)}; empty`) : findings;
}

const isJsonLines = (file) => path.posix.extname(file) === ".jsonl";
const JQ_HOOK = ".lefthook/pre-commit/standards-lint-jq.sh";
const JSON_LINES_RULE = "check_json_lines";
const JSON_LINES_RULE_PATTERN = new RegExp(String.raw`^${JSON_LINES_RULE}\(\) \{\n.*?^\}$`, "msu");

function readJsonLinesRule(standardsDir) {
  const hook = requireStandardsFile(JQ, standardsDir, JQ_HOOK);
  const [rule] = JSON_LINES_RULE_PATTERN.exec(fs.readFileSync(hook, "utf8")) ?? [];
  if (rule !== undefined) return rule;
  throw new Error(
    `jq checks .jsonl files with the shell function ${JSON_LINES_RULE} of ${JQ_HOOK} in melodic-software/standards, and ${hook} does not define it. Fix: in CI, restore the function on standards main, or correct its name or place in tools/jq.mjs of this action if it moved. In a local run, update the standards checkout in STANDARDS_DIR. Not a fix: excluding the .jsonl files.`,
  );
}

function checkJsonLines(cwd, files, { env, standardsDir }) {
  if (files.length === 0) return [];
  const script = `${readJsonLinesRule(standardsDir)}\n${JSON_LINES_RULE} "$1"`;
  return files.flatMap((file) =>
    runScanner({
      tool: JQ,
      command: ["sh", "-c", script, "sh", file],
      cwd,
      env,
      input: "",
      findingsExitCodes: [1],
      parse: ({ stderr }) => parseJsonLinesFindings(stderr, file),
    }),
  );
}

const MODULE_DIRECTIVE =
  /\b(?:include|import)\s+"(?<name>[^"]+)"[^;{]*(?<metadata>\{[^}]*\})?[^;]*;/gu;
const SEARCHED_FOLDERS = /\bsearch"?\s*:\s*(?<folders>"[^"]*"|\[[^\]]*\])/u;
const QUOTED = /"([^"]*)"/gu;

function listSearchedFolders(metadata = "") {
  const { folders = '"."' } = SEARCHED_FOLDERS.exec(metadata)?.groups ?? {};
  return [...folders.matchAll(QUOTED)].map(([, folder]) => folder);
}

function listLoadedModules(rootDir, file) {
  if (isJsonLines(file)) return [];
  const program = fs.readFileSync(path.join(rootDir, file), "utf8");
  return [...program.matchAll(MODULE_DIRECTIVE)].flatMap(({ groups: { name, metadata } }) =>
    listSearchedFolders(metadata).flatMap((folder) =>
      [name, `${name}/${path.posix.basename(name)}`].map((module) =>
        path.posix.join(path.posix.dirname(file), folder, `${module}.jq`),
      ),
    ),
  );
}

function compileWithBaseModules(rootDir, files, { env, base: { ref, pathOf } }) {
  const prefix = repoPrefix(rootDir) ?? "";
  return withBaseTree(rootDir, ref, (baseDir) =>
    files.flatMap((file) =>
      compileJqFile(baseDir, path.posix.relative(prefix, pathOf(file)), env).map((finding) => ({
        ...finding,
        file,
      })),
    ),
  );
}

export function checkJq({ rootDir, env, mode, maxFindings, snapshot, standardsDir }) {
  return runFileScopedRatchet({
    tool: "jq",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    heldToBase: everyFinding,
    listLoadedFiles: listLoadedModules,
    emptyMessage: "No jq or JSON Lines files found",
    scanDir: (cwd, targets, base) => {
      if (targets.length === 0) return [];
      requireOnPath(JQ, env, HOW_TO_INSTALL_JQ);
      const { jsonLines = [], programs = [] } = Object.groupBy(targets, (file) =>
        isJsonLines(file) ? "jsonLines" : "programs",
      );
      const findings = checkJsonLines(cwd, jsonLines, { env, standardsDir });
      if (programs.length === 0) return findings;
      const compiled = base
        ? compileWithBaseModules(cwd, programs, { env, base })
        : programs.flatMap((file) => compileJqFile(cwd, file, env));
      return [...findings, ...compiled];
    },
  });
}
