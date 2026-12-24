/**
 * Tombi TOML static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseTombiGithubFindings } from "#automation-core/checks";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { TOML_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";

const PINNED_TOMBI_VERSION = "1.12.1";
export const TOMBI = { binary: "tombi", version: PINNED_TOMBI_VERSION };
const TOMBI_CONFIG_FILES = ["tombi.toml", ".tombi.toml", ".config/tombi.toml", "pyproject.toml"];
const isTombiConfig = (file) => TOMBI_CONFIG_FILES.includes(file);

/**
 * Execute `tombi lint --offline --diagnostics-format github` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {NodeJS.ProcessEnv} env
 */
function runTombi(cwd, targets, env) {
  const cmd = resolveUvTool(TOMBI, env);
  const lint = (operands, input) =>
    runScanner({
      tool: "tombi",
      command: [...cmd, "lint", "--offline", "--diagnostics-format", "github", ...operands],
      cwd,
      env,
      input,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => parseTombiGithubFindings(`${stdout}\n${stderr}`, cwd),
    });
  const lintPastItsOwnExclusions = (file) =>
    lint(["--stdin-filename", file, "-"], fs.readFileSync(path.join(cwd, file)));
  const { files = [], configs = [] } = Object.groupBy(targets, (file) =>
    isTombiConfig(file) ? "configs" : "files",
  );
  return [
    ...(files.length === 0 ? [] : lint(["--", ...files])),
    ...configs.flatMap(lintPastItsOwnExclusions),
  ];
}

/**
 * Run Tombi TOML lint ratchet check against `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkTombi(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "tombi",
    isConfig: isTombiConfig,
    filePattern: TOML_PATTERN,
    emptyMessage: "No TOML files found",
    scanDir: (cwd, targets) => runTombi(cwd, targets, ctx.env),
  });
}
