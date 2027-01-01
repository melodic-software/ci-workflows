import { parseComplexipyFindings } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { assertValidJsonPayload, runScanner } from "./npm-provisioner.mjs";
import { resolveUvTool } from "./pinned-tool.mjs";
import { requireStandardsFile } from "./standards-config.mjs";
import { withTemporaryFolder } from "./temporary-folders.mjs";

const PINNED_COMPLEXIPY_VERSION = "9.0.0";
export const COMPLEXIPY = { binary: "complexipy", version: PINNED_COMPLEXIPY_VERSION };
const SHARED_CONFIG = "components/complexipy/complexipy.toml";

function runComplexipy(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const cmd = resolveUvTool(COMPLEXIPY, env);
  const configPath = requireStandardsFile("complexipy", standardsDir, SHARED_CONFIG);
  return withTemporaryFolder("complexipy", (cacheDir) =>
    runScanner({
      tool: "complexipy",
      command: [
        ...cmd,
        "--config",
        configPath,
        "--cache-dir",
        cacheDir,
        "--output-format",
        "gitlab",
        "--output",
        "-",
        "--",
        ...targets,
      ],
      cwd,
      env,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => {
        assertValidJsonPayload("complexipy", stdout, "array", stderr);
        return parseComplexipyFindings({ stdout, stderr }, cwd);
      },
    }),
  );
}

export function checkComplexipy(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "complexipy",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    heldToBase: everyFinding,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => runComplexipy(cwd, targets, standardsDir, env),
  });
}
