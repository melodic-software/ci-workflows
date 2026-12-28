import fs from "node:fs";
import path from "node:path";

import { parseJqCompileFindings } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { JQ_PATTERN } from "./git-snapshots.mjs";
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

export function checkJq(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  return runFileScopedRatchet({
    tool: "jq",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: JQ_PATTERN,
    heldToBase: everyFinding,
    emptyMessage: "No jq files found",
    scanDir: (cwd, targets) => {
      if (targets.length === 0) return [];
      requireOnPath(JQ, env, HOW_TO_INSTALL_JQ);
      return targets.flatMap((file) => compileJqFile(cwd, file, env));
    },
  });
}
