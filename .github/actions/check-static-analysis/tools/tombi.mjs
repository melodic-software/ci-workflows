import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FORMAT_CODE, parseTombiGithubFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { describeFormatFix, withoutRepeats } from "./file-findings.mjs";
import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";
import { findInStandards } from "./standards-config.mjs";

const PINNED_TOMBI_VERSION = "1.12.6";
export const TOMBI = { binary: "tombi", version: PINNED_TOMBI_VERSION };
const TOMBI_CONFIG_FILES = ["tombi.toml", ".tombi.toml", ".config/tombi.toml", "pyproject.toml"];
const CONFIG_IS_UNREADABLE = "failed to load config";
const UNFORMATTED_CODE = "not-formatted";
const isFormatFinding = ({ code }) => code === FORMAT_CODE;
const isTombiConfig = (file) => TOMBI_CONFIG_FILES.includes(file);

function findUnformattedUnlessConfigIsBroken(targets, run, lintFindings) {
  try {
    return findUnformatted(targets, run);
  } catch (error) {
    const hasFindingInConfig = lintFindings.some(({ file }) => isTombiConfig(file));
    if (hasFindingInConfig && error.message.includes(CONFIG_IS_UNREADABLE)) return [];
    throw error;
  }
}

function findUnformatted(targets, run) {
  return run(["format", "--check"], ["--", ...targets]).map((finding) =>
    finding.code === UNFORMATTED_CODE
      ? describeFormatFix(
          { ...finding, code: FORMAT_CODE },
          `tombi format --offline --no-cache -- ${shellQuote(finding.file)}`,
        )
      : finding,
  );
}

export function withTombiLintEnv(standardsDir, env, run) {
  const configFile = findInStandards(standardsDir, "components", "tombi", "tombi.toml");
  if (!configFile) return run(env);
  const schemasDir = findInStandards(standardsDir, "components", "tombi", "schemas");
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "sa-tombi-cfg-"));
  try {
    const tombiDir = path.join(configHome, "tombi");
    fs.mkdirSync(tombiDir, { recursive: true });
    fs.copyFileSync(configFile, path.join(tombiDir, "config.toml"));
    if (schemasDir) {
      fs.cpSync(schemasDir, path.join(tombiDir, "schemas"), { recursive: true });
    }
    return run({ ...env, XDG_CONFIG_HOME: configHome, APPDATA: configHome });
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
}

function runTombi(cwd, targets, standardsDir, env) {
  const cmd = resolveUvTool(TOMBI, env);
  const run = (subcommand, operands, { input, runEnv = env } = {}) =>
    runScanner({
      tool: "tombi",
      command: [
        ...cmd,
        ...subcommand,
        "--offline",
        "--no-cache",
        "--diagnostics-format",
        "github",
        ...operands,
      ],
      cwd,
      env: runEnv,
      input,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => parseTombiGithubFindings(`${stdout}\n${stderr}`, cwd),
    });
  const { files = [], configs = [] } = Object.groupBy(targets, (file) =>
    isTombiConfig(file) ? "configs" : "files",
  );
  const lintFindings = withTombiLintEnv(standardsDir, env, (lintEnv) => {
    const lintPastItsOwnExclusions = (file) =>
      run(["lint"], ["--stdin-filename", file, "-"], {
        input: fs.readFileSync(path.join(cwd, file)),
        runEnv: lintEnv,
      });
    return [
      ...(files.length === 0 ? [] : run(["lint"], ["--", ...files], { runEnv: lintEnv })),
      ...configs.flatMap(lintPastItsOwnExclusions),
    ];
  });
  const formatFindings = findUnformattedUnlessConfigIsBroken(targets, run, lintFindings);
  return [...lintFindings, ...withoutRepeats(formatFindings, lintFindings)];
}

export function checkTombi(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "tombi",
    isConfig: isTombiConfig,
    heldToBase: isFormatFinding,
    emptyMessage: "No TOML files found",
    scanDir: (cwd, targets) => runTombi(cwd, targets, ctx.standardsDir, ctx.env),
  });
}
