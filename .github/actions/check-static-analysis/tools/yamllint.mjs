import { parseYamllintParsableFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { YAML_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";
import { requireStandardsConfig } from "./standards-config.mjs";

const PINNED_YAMLLINT_VERSION = "1.38.0";
export const YAMLLINT = { binary: "yamllint", version: PINNED_YAMLLINT_VERSION };

function runYamllint(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const cmd = resolveUvTool(YAMLLINT, env);
  const configPath = requireStandardsConfig("yamllint", standardsDir, ".yamllint.yaml");
  return runScanner({
    tool: "yamllint",
    command: [...cmd, "-f", "parsable", "--config-file", configPath, "--", ...targets],
    cwd,
    env,
    findingsExitCodes: [1, 2],
    parse: ({ stdout }) => parseYamllintParsableFindings(stdout, cwd),
  });
}

export function checkYamllint(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "yamllint",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: YAML_PATTERN,
    emptyMessage: "No YAML files found",
    scanDir: (cwd, targets) => runYamllint(cwd, targets, standardsDir, env),
  });
}
