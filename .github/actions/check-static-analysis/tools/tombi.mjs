import fs from "node:fs";
import path from "node:path";

import { FORMAT_CODE, parseTombiGithubFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { describeFormatFix, withoutRepeats } from "./file-findings.mjs";
import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { TOML_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";

const PINNED_TOMBI_VERSION = "1.12.1";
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

function runTombi(cwd, targets, env) {
  const cmd = resolveUvTool(TOMBI, env);
  const run = (subcommand, operands, input) =>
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
      env,
      input,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => parseTombiGithubFindings(`${stdout}\n${stderr}`, cwd),
    });
  const lintPastItsOwnExclusions = (file) =>
    run(["lint"], ["--stdin-filename", file, "-"], fs.readFileSync(path.join(cwd, file)));
  const { files = [], configs = [] } = Object.groupBy(targets, (file) =>
    isTombiConfig(file) ? "configs" : "files",
  );
  const lintFindings = [
    ...(files.length === 0 ? [] : run(["lint"], ["--", ...files])),
    ...configs.flatMap(lintPastItsOwnExclusions),
  ];
  const formatFindings = findUnformattedUnlessConfigIsBroken(targets, run, lintFindings);
  return [...lintFindings, ...withoutRepeats(formatFindings, lintFindings)];
}

export function checkTombi(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "tombi",
    isConfig: isTombiConfig,
    filePattern: TOML_PATTERN,
    heldToBase: isFormatFinding,
    emptyMessage: "No TOML files found",
    scanDir: (cwd, targets) => runTombi(cwd, targets, ctx.env),
  });
}
