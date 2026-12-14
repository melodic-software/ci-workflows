/**
 * Install the npm dependencies of the packages a diff touches, so `biome` resolves their
 * imports. Each install runs outside the checkout from a copy of the package's
 * `package.json` and `package-lock.json`, with lifecycle scripts off and no PR-controlled
 * `.npmrc`, and only when every locked package comes from the public npm registry with an
 * integrity hash. The installed `node_modules` is linked into the package directory.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildIsolatedNpmEnv } from "./npm-provisioner.mjs";

const REGISTRY_TARBALL_PREFIX = "https://registry.npmjs.org/";
const INSTALL_BUDGET_MS = 300_000;

/**
 * Directories of the npm packages (nearest `package.json` with a `package-lock.json`)
 * that contain `changedFiles`, relative to `rootDir`, sorted.
 * @param {string} rootDir
 * @param {readonly string[]} changedFiles
 * @returns {string[]}
 */
export function touchedNpmPackages(rootDir, changedFiles) {
  const packages = new Set();
  for (const file of changedFiles) {
    let dir = path.posix.dirname(file);
    for (;;) {
      const abs = path.join(rootDir, dir);
      if (fs.existsSync(path.join(abs, "package.json"))) {
        if (fs.existsSync(path.join(abs, "package-lock.json")))
          packages.add(dir);
        break;
      }
      if (dir === ".") break;
      dir = path.posix.dirname(dir);
    }
  }
  return [...packages].sort();
}

/**
 * Why `lockText` cannot be installed under this policy, or `""` when every locked package
 * resolves to a public npm registry tarball with an integrity hash.
 * @param {string} lockText
 */
export function lockfileProblem(lockText) {
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return "package-lock.json is not valid JSON";
  }
  if (!lock || typeof lock.packages !== "object" || lock.packages === null) {
    return "package-lock.json has no packages map (lockfileVersion 2 or later is needed)";
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "") continue;
    const resolved = typeof entry?.resolved === "string" ? entry.resolved : "";
    if (
      !resolved.startsWith(REGISTRY_TARBALL_PREFIX) ||
      typeof entry.integrity !== "string"
    ) {
      return `${key} is not a public npm registry tarball with an integrity hash`;
    }
  }
  return "";
}

/**
 * Install one package's locked dependencies outside the checkout and link them in.
 * Returns `""` on success or the reason it was skipped or failed.
 * @param {string} rootDir
 * @param {string} pkg
 * @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 */
function installPackage(rootDir, pkg, env, timeoutMs) {
  const pkgDir = path.join(rootDir, pkg);
  const linkPath = path.join(pkgDir, "node_modules");
  if (fs.lstatSync(linkPath, { throwIfNoEntry: false })) return "";
  const lockText = fs.readFileSync(
    path.join(pkgDir, "package-lock.json"),
    "utf8",
  );
  const problem = lockfileProblem(lockText);
  if (problem) return problem;
  const stageRoot = env.RUNNER_TEMP || os.tmpdir();
  const stageDir = fs.mkdtempSync(path.join(stageRoot, "sa-deps-"));
  fs.copyFileSync(
    path.join(pkgDir, "package.json"),
    path.join(stageDir, "package.json"),
  );
  fs.writeFileSync(path.join(stageDir, "package-lock.json"), lockText, "utf8");
  const emptyNpmrc = path.join(stageDir, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  const res = spawnSync(
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: stageDir,
      env: buildIsolatedNpmEnv(env, emptyNpmrc),
      encoding: "utf8",
      timeout: timeoutMs,
    },
  );
  if (res.error || res.status !== 0) {
    const detail =
      res.error?.message || (res.stderr || "").trim().split("\n").pop() || "";
    return `npm ci failed (${detail || `exit ${String(res.status)}`})`;
  }
  const staged = path.join(stageDir, "node_modules");
  if (fs.existsSync(staged)) fs.symlinkSync(staged, linkPath, "junction");
  return "";
}

/**
 * Install the dependencies of every npm package containing a changed JS/TS file, within a
 * shared time budget. A package that cannot be installed is reported and left as it was,
 * so its imports stay unresolved exactly as without this step.
 * @param {string} rootDir
 * @param {readonly string[]} changedFiles
 * @param {NodeJS.ProcessEnv} env
 * @param {{ readonly log?: (line: string) => void; readonly now?: () => number }} [options]
 * @returns {string[]} the packages whose dependencies are now installed
 */
export function installTouchedPackageDependencies(
  rootDir,
  changedFiles,
  env,
  options = {},
) {
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const now = options.now ?? Date.now;
  const deadline = now() + INSTALL_BUDGET_MS;
  /** @type {string[]} */
  const installed = [];
  for (const pkg of touchedNpmPackages(rootDir, changedFiles)) {
    const remaining = deadline - now();
    const reason =
      remaining > 0
        ? installPackage(rootDir, pkg, env, remaining)
        : "the dependency install time budget is used up";
    if (reason) {
      log(`[warn] biome: dependencies of ${pkg} not installed: ${reason}`);
    } else {
      installed.push(pkg);
    }
  }
  return installed;
}
