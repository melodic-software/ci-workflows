import fs from "node:fs";
import path from "node:path";

import { parseHadolintJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { DOCKERFILE_PATTERN } from "./git-snapshots.mjs";
import { runScanner } from "./npm-provisioner.mjs";
import { resolvePinnedTool } from "./pinned-tool.mjs";
import { requireStandardsConfig } from "./standards-config.mjs";

const INSTALLER = path.join(import.meta.dirname, "../install-hadolint.sh");
const [, installedVersion] = /^version="(.+)"$/mu.exec(fs.readFileSync(INSTALLER, "utf8"));
export const HADOLINT = {
  binary: "hadolint",
  version: installedVersion,
  releaseSuffix: "-no-git",
};

function runHadolint(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const cmd = resolvePinnedTool(HADOLINT, env, () => undefined);
  const configPath = requireStandardsConfig("hadolint", standardsDir, ".hadolint.yaml");
  return runScanner({
    tool: "hadolint",
    command: [...cmd, "-f", "json", "--config", configPath, "--", ...targets],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => parseHadolintJsonFindings(stdout, cwd),
  });
}

export function checkHadolint(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "hadolint",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: DOCKERFILE_PATTERN,
    emptyMessage: "No Dockerfiles found",
    scanDir: (cwd, targets) => runHadolint(cwd, targets, standardsDir, env),
  });
}
