/**
 * Install the npm dependencies that `biome` (the packages a diff touches) and `knip` (the
 * root package) resolve. Each install takes the package's `package.json` and
 * `package-lock.json` from the base branch, and for `biome` only when the checkout's
 * copies match them byte for byte, so a change to either file keeps that package on the
 * uninstalled path. The install runs outside the
 * checkout with lifecycle scripts off, no checkout `.npmrc` and a private cache, and only
 * when every locked package comes from the public npm registry with a sha512 integrity
 * hash. The installed `node_modules` is linked into the package directory.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { baseFile } from "./git-snapshots.mjs";
import { buildIsolatedNpmEnv } from "./npm-provisioner.mjs";
import {
  lockfileProblem,
  manifestProblem,
  mayDeclareDependencies,
  packagesChangedInLock,
} from "./package-policy.mjs";

const ALLOW_SETTINGS = [
  "allow-git",
  "allow-remote",
  "allow-file",
  "allow-directory",
];
const INSTALL_BUDGET_MS = 120_000;
const BUDGET_USED_UP = "the dependency install time budget is used up";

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
 * The settings in {@link ALLOW_SETTINGS} that this npm knows (it reports an unknown one as
 * `undefined`), or `null` when the probe itself fails.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 * @returns {string[] | null}
 */
function knownAllowSettings(cwd, env, timeoutMs) {
  const res = spawnSync(
    "npm",
    ["config", "get", "--workspaces=false", ...ALLOW_SETTINGS],
    { cwd, env, encoding: "utf8", timeout: timeoutMs },
  );
  if (res.error || res.status !== 0) return null;
  const values = new Map(
    (res.stdout || "")
      .trim()
      .split("\n")
      .map((line) => line.trim().split("=")),
  );
  return ALLOW_SETTINGS.filter((key) => {
    const value = values.get(key);
    return value !== undefined && value !== "" && value !== "undefined";
  });
}

/**
 * Point npm at a cache under the job's temp directory, so nothing an install fetches lands
 * in a cache that later jobs or runs on the same runner share, and drop any job-set
 * `allow-*` setting so the probe sees npm's own defaults.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cacheDir
 */
function privateCacheEnv(env, cacheDir) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^npm_config_(?:cache|allow[-_])/iu.test(key)) delete out[key];
  }
  out.npm_config_cache = cacheDir;
  return out;
}

/** @param {string} file */
function isRegularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * @typedef {{ readonly reason: string; readonly link?: string }} InstallOutcome
 *   `reason` is `""` on success
 * @typedef {{ readonly deadline: number; readonly now: () => number; readonly isRootInstall: boolean; allow?: string[] | null }} InstallRun
 *   shared by the packages of one run; `allow` is probed once, on first use
 */

/**
 * Install one package's locked dependencies outside the checkout and link them in.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} pkg
 * @param {NodeJS.ProcessEnv} env
 * @param {InstallRun} run
 * @returns {InstallOutcome}
 */
function installPackage(rootDir, baseRef, pkg, env, run) {
  try {
    return stageAndLink(rootDir, baseRef, pkg, env, run);
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} pkg
 * @param {NodeJS.ProcessEnv} env
 * @param {InstallRun} run
 * @returns {InstallOutcome}
 */
function stageAndLink(rootDir, baseRef, pkg, env, run) {
  const pkgDir = path.join(rootDir, pkg);
  if (fs.realpathSync(pkgDir) !== path.join(fs.realpathSync(rootDir), pkg)) {
    return { reason: "the package directory is reached through a symlink" };
  }
  const linkPath = path.join(pkgDir, "node_modules");
  if (fs.existsSync(linkPath)) return { reason: "" };
  /** @type {string[]} */
  const texts = [];
  for (const name of ["package.json", "package-lock.json"]) {
    const base = baseFile(rootDir, baseRef, path.posix.join(pkg, name));
    if (!base) {
      return { reason: `${name} is not a regular file on the base branch` };
    }
    const headPath = path.join(pkgDir, name);
    if (
      !run.isRootInstall &&
      (!isRegularFile(headPath) || !fs.readFileSync(headPath).equals(base))
    ) {
      return { reason: `${name} differs from the base branch` };
    }
    texts.push(base.toString("utf8"));
  }
  const [manifestText, lockText] = texts;
  const policy = { allowRootFields: run.isRootInstall };
  const problem =
    manifestProblem(manifestText, policy) || lockfileProblem(lockText, policy);
  if (problem) return { reason: problem };
  const stageRoot = env.RUNNER_TEMP;
  if (!stageRoot) return { reason: "RUNNER_TEMP is not set" };
  const stageDir = fs.mkdtempSync(path.join(stageRoot, "sa-deps-"));
  fs.writeFileSync(path.join(stageDir, "package.json"), manifestText, "utf8");
  fs.writeFileSync(path.join(stageDir, "package-lock.json"), lockText, "utf8");
  const emptyNpmrc = path.join(stageDir, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  const npmEnv = privateCacheEnv(
    buildIsolatedNpmEnv(env, emptyNpmrc),
    path.join(stageRoot, "sa-deps-npm-cache"),
  );
  if (run.allow === undefined) {
    const left = run.deadline - run.now();
    if (left <= 0) return { reason: BUDGET_USED_UP };
    run.allow = knownAllowSettings(stageDir, npmEnv, Math.min(30_000, left));
  }
  if (run.allow === null) {
    return { reason: "npm could not report its allow-git settings" };
  }
  const missing = ALLOW_SETTINGS.filter((key) => !run.allow?.includes(key));
  if (missing.length > 0) {
    return { reason: `this npm does not know ${missing.join(", ")}` };
  }
  const remaining = run.deadline - run.now();
  if (remaining <= 0) return { reason: BUDGET_USED_UP };
  const res = spawnSync(
    "npm",
    [
      "ci",
      "--workspaces=false",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-timeout=30000",
      "--fetch-retries=1",
      ...ALLOW_SETTINGS.map((key) => `--${key}=none`),
    ],
    {
      cwd: stageDir,
      env: npmEnv,
      encoding: "utf8",
      timeout: remaining,
    },
  );
  if (res.error || res.status !== 0) {
    const detail =
      res.error?.message || (res.stderr || "").trim().split("\n").pop() || "";
    return {
      reason: `npm ci failed (${detail || `exit ${String(res.status)}`})`,
    };
  }
  const staged = path.join(stageDir, "node_modules");
  if (run.isRootInstall) {
    describeChangedPackages(staged, lockText, pkgDir);
  }
  if (!fs.existsSync(staged)) return { reason: "" };
  if (fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(linkPath);
  }
  fs.symlinkSync(staged, linkPath, "junction");
  return { reason: "", link: linkPath };
}

function describeChangedPackages(modulesDir, baseLockText, pkgDir) {
  const headLock = path.join(pkgDir, "package-lock.json");
  if (!isRegularFile(headLock)) return;
  const headLockText = fs.readFileSync(headLock, "utf8");
  for (const { name, ...locked } of packagesChangedInLock(
    baseLockText,
    headLockText,
  )) {
    const manifest = path.join(modulesDir, name, "package.json");
    const installed = isRegularFile(manifest)
      ? JSON.parse(fs.readFileSync(manifest, "utf8"))
      : { name };
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ ...installed, ...locked }));
  }
}

/**
 * Remove the `node_modules` links an install created, so they do not outlive the scan.
 * @param {readonly string[]} links
 */
export function removeDependencyLinks(links) {
  for (const link of links) fs.rmSync(link, { force: true });
}

/**
 * Install the dependencies of every npm package containing a changed JS/TS file, within a
 * shared time budget, from that package's manifest and lockfile on the base ref. Nothing
 * is installed unless the base branch is the repository's default branch. Changed files
 * that no longer exist select nothing. A package that cannot be installed is reported and
 * left as it was, so its imports stay unresolved exactly as without this step. Pass the
 * returned `links` to {@link removeDependencyLinks} once the scans are done.
 * @param {string} rootDir
 * @param {{ readonly ref: string; readonly branch: string; readonly defaultBranch: string }} base
 *   the resolved base ref the files are read from, the base branch name it was resolved
 *   from, and the repository's default branch from the event context
 * @param {readonly string[]} changedFiles
 * @param {NodeJS.ProcessEnv} env
 * @param {{ readonly log?: (line: string) => void; readonly now?: () => number }} [options]
 * @returns {{ installed: string[]; links: string[] }} the packages whose dependencies are
 *   now installed, and the links created for them
 */
export function installTouchedPackageDependencies(
  rootDir,
  base,
  changedFiles,
  env,
  options = {},
) {
  const present = changedFiles.filter((p) =>
    fs.existsSync(path.join(rootDir, p)),
  );
  return installPackages(
    rootDir,
    base,
    touchedNpmPackages(rootDir, present),
    env,
    { ...options, tool: "biome", isRootInstall: false },
  );
}

export function installRootPackageDependencies(
  rootDir,
  base,
  env,
  options = {},
) {
  if (fs.existsSync(path.join(rootDir, "node_modules"))) {
    return { installed: ["."], links: [] };
  }
  const manifest = fs.readFileSync(path.join(rootDir, "package.json"), "utf8");
  if (!mayDeclareDependencies(manifest)) return { installed: [], links: [] };
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  return installPackages(rootDir, base, ["."], env, {
    ...options,
    log: (line) =>
      log(`${line}. Findings about packages and commands may be wrong.`),
    tool: "knip",
    isRootInstall: true,
  });
}

function installPackages(rootDir, base, packages, env, options) {
  const { tool, isRootInstall } = options;
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  if (!base.defaultBranch || base.branch !== base.defaultBranch) {
    log(
      `[warn] ${tool}: dependencies not installed: the base branch (${base.branch || "none"}) is not the repository's default branch (${base.defaultBranch || "unknown"})`,
    );
    return { installed: [], links: [] };
  }
  const baseRef = base.ref;
  const now = options.now ?? Date.now;
  /** @type {InstallRun} */
  const run = { deadline: now() + INSTALL_BUDGET_MS, now, isRootInstall };
  /** @type {string[]} */
  const installed = [];
  /** @type {string[]} */
  const links = [];
  for (const pkg of packages) {
    /** @type {InstallOutcome} */
    const { reason, link } =
      run.deadline - now() > 0
        ? installPackage(rootDir, baseRef, pkg, env, run)
        : { reason: BUDGET_USED_UP };
    if (link) links.push(link);
    if (reason) {
      log(`[warn] ${tool}: dependencies of ${pkg} not installed: ${reason}`);
    } else {
      installed.push(pkg);
    }
  }
  return { installed, links };
}
