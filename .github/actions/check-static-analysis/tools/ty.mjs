/**
 * Astral `ty` 1.0 Python type-checking adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseTyConciseFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { hasCommand, runScanner } from "./npm-provisioner.mjs";

const PINNED_TY_VERSION = "1.5.0";
const PINNED_REQUIREMENT_LINE =
  /^(?:#.*|(?:[a-z\d][\w.-]*(?:\[[\w,.-]+\])?==[\w.!+]+(?:\s*;[\w\s.'"<>=!~()]*?)?)?(?:\s*--hash=sha256:[\da-f]{64})*\s*\\?)$/iu;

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

/** @param {string} file */
function holdsOnlyPinnedPackages(file) {
  return (
    fs.existsSync(file) &&
    fs
      .readFileSync(file, "utf8")
      .split(/[\r\n]/u)
      .every((line) => PINNED_REQUIREMENT_LINE.test(line.trim()))
  );
}

/**
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @returns {{ uvxArgs: string[], files: string[] }[]}
 */
export function groupByPinnedRequirements(cwd, targets) {
  /** @type {Map<string, string[]>} */
  const groups = new Map();
  for (const target of targets) {
    const beside = path.posix.join(
      path.posix.dirname(target),
      "requirements.txt",
    );
    const requirements = holdsOnlyPinnedPackages(path.join(cwd, beside))
      ? beside
      : "";
    groups.set(requirements, [...(groups.get(requirements) ?? []), target]);
  }
  return [...groups].map(([requirements, files]) => ({
    uvxArgs: requirements
      ? ["--no-build", "--with-requirements", requirements]
      : [],
    files,
  }));
}

/**
 * Execute `ty check --output-format concise` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function runTy(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const runs = hasCommand("ty", env)
    ? [{ tool: "ty", launcher: ["ty"], files: targets }]
    : groupByPinnedRequirements(cwd, targets).map(({ uvxArgs, files }) => ({
        tool: uvxArgs.length
          ? `ty with the packages of ${uvxArgs.at(-1)} (each pin needs a wheel for this runner: if uv cannot install one, pin a version that has it; removing the pin is not a fix)`
          : "ty",
        launcher: ["uvx", ...uvxArgs, `ty@${PINNED_TY_VERSION}`],
        files,
      }));
  return runs.flatMap(({ tool, launcher, files }) =>
    runScanner({
      tool,
      command: [
        ...launcher,
        "check",
        "--force-exclude",
        "--output-format",
        "concise",
        "--no-progress",
        ...files,
      ],
      cwd,
      env: buildTyEnv(standardsDir, env),
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) =>
        parseTyConciseFindings(`${stdout}\n${stderr}`, cwd),
    }),
  );
}

/**
 * Run `ty` type-checking ratchet against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkTy(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "ty",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => runTy(cwd, targets, standardsDir || "", env),
  });
}
