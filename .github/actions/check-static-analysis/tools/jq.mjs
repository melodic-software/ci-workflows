import fs from "node:fs";
import path from "node:path";

import { parseJqCompileFindings } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { JQ_PATTERN, repoPrefix, withBaseTree } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { requireOnPath } from "./pinned-tool.mjs";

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

const MODULE_DIRECTIVE =
  /\b(?:include|import)\s+"(?<name>[^"]+)"[^;{]*(?<metadata>\{[^}]*\})?[^;]*;/gu;
const SEARCHED_FOLDERS = /\bsearch"?\s*:\s*(?<folders>"[^"]*"|\[[^\]]*\])/u;
const QUOTED = /"([^"]*)"/gu;

function listSearchedFolders(metadata = "") {
  const { folders = '"."' } = SEARCHED_FOLDERS.exec(metadata)?.groups ?? {};
  return [...folders.matchAll(QUOTED)].map(([, folder]) => folder);
}

function listLoadedModules(rootDir, file) {
  const program = fs.readFileSync(path.join(rootDir, file), "utf8");
  return [...program.matchAll(MODULE_DIRECTIVE)].flatMap(({ groups: { name, metadata } }) =>
    listSearchedFolders(metadata).flatMap((folder) =>
      [name, `${name}/${path.posix.basename(name)}`].flatMap((module) =>
        [".jq", ".json"].map((extension) =>
          path.posix.join(path.posix.dirname(file), folder, `${module}${extension}`),
        ),
      ),
    ),
  );
}

function withProgramsThatLoad({ rootDir, snapshot: { changedAll, renames, repoFiles } }) {
  const fromRepositoryRoot = (file) => `${repoPrefix(rootDir) ?? ""}${file}`;
  const programs = repoFiles
    .filter((file) => JQ_PATTERN.test(file) && fs.existsSync(path.join(rootDir, file)))
    .map((file) => ({
      file: fromRepositoryRoot(file),
      modules: listLoadedModules(rootDir, file).map(fromRepositoryRoot),
    }));
  const affected = new Set([...changedAll, ...renames.keys()]);
  for (const changedFile of affected) {
    for (const { file, modules } of programs) {
      if (modules.includes(changedFile)) affected.add(file);
    }
  }
  return [...affected];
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

export function checkJq(ctx) {
  const { rootDir, env, mode, maxFindings } = ctx;
  const snapshot = ctx.snapshot.changedAll
    ? { ...ctx.snapshot, changedAll: withProgramsThatLoad(ctx) }
    : ctx.snapshot;
  return runFileScopedRatchet({
    tool: "jq",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: JQ_PATTERN,
    heldToBase: everyFinding,
    emptyMessage: "No jq files found",
    scanDir: (cwd, targets, base) => {
      if (targets.length === 0) return [];
      requireOnPath(JQ, env, HOW_TO_INSTALL_JQ);
      if (base) return compileWithBaseModules(cwd, targets, { env, base });
      return targets.flatMap((file) => compileJqFile(cwd, file, env));
    },
  });
}
