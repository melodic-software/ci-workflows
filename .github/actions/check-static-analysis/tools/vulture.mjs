import { parseVultureTextFindings } from "#automation-core/checks";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";

const PINNED_VULTURE_VERSION = "2.16";
export const VULTURE = { binary: "vulture", version: PINNED_VULTURE_VERSION };

function runVulture(cwd, targets, env) {
  if (targets.length === 0) return [];
  const cmd = resolveUvTool(VULTURE, env);
  return runScanner({
    tool: "vulture",
    command: [...cmd, "--min-confidence", "80", "--", ...targets],
    cwd,
    env,
    findingsExitCodes: [3],
    parse: ({ stdout }) => parseVultureTextFindings(stdout, cwd),
  });
}

export function checkVulture(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "vulture",
    isConfig: (file) => file === "pyproject.toml",
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    clearsFindingsAcrossFiles: true,
    scanDir: (cwd, targets) => runVulture(cwd, targets, ctx.env),
  });
}
