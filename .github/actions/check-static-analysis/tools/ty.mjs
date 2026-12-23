/**
 * Astral `ty` 1.0 Python type-checking adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseTyConciseFindings } from "#automation-core/checks";

import { runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { hasCommand, runScanner } from "./npm-provisioner.mjs";
import {
  parseRequiresPythonTargetVersion,
  parseTomlStringEntries,
  readRegularFile,
} from "./ruff.mjs";

const PINNED_TY_VERSION = "1.5.0";

/**
 * Build the `ty` environment so `standards/components/ty/ty.toml` is discovered
 * as user-level config (via `XDG_CONFIG_HOME` on POSIX and `APPDATA` on Windows)
 * while still allowing project-level `ty.toml` or `[tool.ty]` in `pyproject.toml`
 * to override per-repo settings.
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function buildTyEnv(standardsDir, env) {
  const stdDir = String(standardsDir || "").trim();
  const cfgPath = stdDir
    ? path.join(stdDir, "components", "ty", "ty.toml")
    : "";
  if (!cfgPath || !fs.existsSync(cfgPath)) return env;
  const cfgRoot = path.join(stdDir, "components");
  return {
    ...env,
    XDG_CONFIG_HOME: cfgRoot,
    APPDATA: cfgRoot,
  };
}

function readPythonMinor(rootDir) {
  const [tyConfig, pyproject] = ["ty.toml", "pyproject.toml"].map((name) =>
    readRegularFile(path.join(rootDir, name)),
  );
  const version =
    tyConfig === null
      ? parseTomlStringEntries(pyproject ?? "").get(
          "tool.ty.environment.python-version",
        )
      : parseTomlStringEntries(tyConfig).get("environment.python-version");
  const [, minor] =
    /^(?:3\.|py3)(\d+)$/u.exec(
      version ?? parseRequiresPythonTargetVersion(pyproject ?? ""),
    ) ?? [];
  return minor === undefined ? undefined : Number(minor);
}

const raisedVersionArgs = (cwd, changedMinor) =>
  changedMinor > readPythonMinor(cwd)
    ? ["--python-version", `3.${String(changedMinor)}`]
    : [];

/**
 * Execute `ty check --output-format concise` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly standardsDir?: string; readonly env: NodeJS.ProcessEnv; readonly changedMinor?: number }} judged
 */
function runTy(cwd, targets, { standardsDir, env, changedMinor }) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("ty", env)
    ? ["ty"]
    : ["uvx", `ty@${PINNED_TY_VERSION}`];
  return runScanner({
    tool: "ty",
    command: [
      ...cmd,
      "check",
      "--force-exclude",
      "--output-format",
      "concise",
      "--no-progress",
      ...raisedVersionArgs(cwd, changedMinor),
      "--",
      ...targets,
    ],
    cwd,
    env: buildTyEnv(standardsDir ?? "", env),
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) =>
      parseTyConciseFindings(`${stdout}\n${stderr}`, cwd),
  });
}

/**
 * Run `ty` type-checking ratchet against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkTy(ctx) {
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "ty",
    isConfig: (file) => file === "ty.toml" || file === "pyproject.toml",
    isUnusedSuppression: ({ code }) => code === "unused-ignore-comment",
    readChange: () => ({ changedMinor: readPythonMinor(ctx.rootDir) }),
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: runTy,
  });
}
