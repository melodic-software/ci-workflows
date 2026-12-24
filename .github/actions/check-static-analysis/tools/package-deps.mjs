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
import { writeError } from "./step-log.mjs";

const ALLOW_SETTINGS = ["allow-git", "allow-remote", "allow-file", "allow-directory"];
const PACKAGE_FILES = ["package.json", "package-lock.json"];
const INSTALL_BUDGET_MS = 120_000;
const BUDGET_USED_UP = "the dependency install time budget is used up";

export function touchedNpmPackages(rootDir, changedFiles) {
  const packages = new Set();
  for (const file of changedFiles) {
    let dir = path.posix.dirname(file);
    for (;;) {
      const abs = path.join(rootDir, dir);
      if (fs.existsSync(path.join(abs, "package.json"))) {
        if (fs.existsSync(path.join(abs, "package-lock.json"))) packages.add(dir);
        break;
      }
      if (dir === ".") break;
      dir = path.posix.dirname(dir);
    }
  }
  return [...packages].sort((one, other) => (one < other ? -1 : 1));
}

function knownAllowSettings(cwd, env, timeoutMs) {
  const res = spawnSync("npm", ["config", "get", "--workspaces=false", ...ALLOW_SETTINGS], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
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

function privateCacheEnv(env, cacheDir) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^npm_config_(?:cache|allow[-_])/iu.test(key)) delete out[key];
  }
  out.npm_config_cache = cacheDir;
  return out;
}

function isRegularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function installPackage(rootDir, baseRef, pkg, env, run) {
  try {
    return stageAndLink(rootDir, baseRef, pkg, env, run);
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

function readUnchangedPackage(rootDir, baseRef, pkg) {
  const texts = [];
  for (const name of PACKAGE_FILES) {
    const file = path.posix.join(pkg, name);
    const base = baseFile(rootDir, baseRef, file);
    if (!base) return { reason: `${name} is not a regular file on the base branch` };
    const head = path.join(rootDir, file);
    if (!isRegularFile(head) || !fs.readFileSync(head).equals(base)) {
      return { reason: `${name} differs from the base branch` };
    }
    texts.push(base.toString("utf8"));
  }
  return { texts };
}

function readRootPackage(rootDir, baseRef, pkg, renames) {
  const formerFolders = [...renames]
    .filter(([, current]) => PACKAGE_FILES.some((name) => current === path.posix.join(pkg, name)))
    .map(([former]) => path.posix.dirname(former));
  for (const folder of [pkg, ...formerFolders]) {
    const files = PACKAGE_FILES.map((name) =>
      baseFile(rootDir, baseRef, path.posix.join(folder, name)),
    );
    if (files.every(Boolean)) return { texts: files.map(String) };
  }
  const isLocked = packagesChangedInLock("", readLockfile(path.join(rootDir, pkg))).length > 0;
  return isLocked
    ? { isNew: true }
    : {
        reason:
          "package-lock.json is not there or lists no packages. Fix: commit the one that npm install writes",
      };
}

function linkPackages(staged, linkPath) {
  if (!fs.existsSync(staged)) return { reason: "" };
  if (fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(linkPath);
  }
  fs.symlinkSync(staged, linkPath, "junction");
  return { reason: "", link: linkPath };
}

function stageAndLink(rootDir, baseRef, pkg, env, run) {
  const pkgDir = path.join(rootDir, pkg);
  if (fs.realpathSync(pkgDir) !== path.join(fs.realpathSync(rootDir), pkg)) {
    return { reason: "the package directory is reached through a symlink" };
  }
  const linkPath = path.join(pkgDir, "node_modules");
  if (fs.existsSync(linkPath)) return { reason: "" };
  const { reason, isNew, texts } = run.isRootInstall
    ? readRootPackage(rootDir, baseRef, pkg, run.renames)
    : readUnchangedPackage(rootDir, baseRef, pkg);
  if (reason) return { reason };
  const stageRoot = env.RUNNER_TEMP;
  if (!stageRoot) return { reason: "RUNNER_TEMP is not set" };
  if (isNew) {
    const staged = path.join(fs.mkdtempSync(path.join(stageRoot, "sa-deps-")), "node_modules");
    describeChangedPackages(staged, "", pkgDir);
    return linkPackages(staged, linkPath);
  }
  const [manifestText, lockText] = texts;
  const policy = { allowRootFields: run.isRootInstall };
  const problem = manifestProblem(manifestText, policy) || lockfileProblem(lockText, policy);
  if (problem) return { reason: problem };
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
    const detail = res.error?.message || (res.stderr || "").trim().split("\n").pop() || "";
    return {
      reason: `npm ci failed (${detail || `exit ${String(res.status)}`})`,
    };
  }
  const staged = path.join(stageDir, "node_modules");
  if (run.isRootInstall) {
    describeChangedPackages(staged, lockText, pkgDir);
  }
  return linkPackages(staged, linkPath);
}

function readLockfile(pkgDir) {
  const lockfile = path.join(pkgDir, "package-lock.json");
  return isRegularFile(lockfile) ? fs.readFileSync(lockfile, "utf8") : "";
}

function describeChangedPackages(modulesDir, baseLockText, pkgDir) {
  for (const { name, ...locked } of packagesChangedInLock(baseLockText, readLockfile(pkgDir))) {
    const manifest = path.join(modulesDir, name, "package.json");
    const installed = isRegularFile(manifest)
      ? JSON.parse(fs.readFileSync(manifest, "utf8"))
      : { name };
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ ...installed, ...locked }));
  }
}

export function removeDependencyLinks(links) {
  for (const link of links) fs.rmSync(link, { force: true });
}

export function installTouchedPackageDependencies(rootDir, base, changedFiles, env, options = {}) {
  const present = changedFiles.filter((p) => fs.existsSync(path.join(rootDir, p)));
  return installPackages(rootDir, base, touchedNpmPackages(rootDir, present), env, {
    ...options,
    tool: "biome",
    isRootInstall: false,
  });
}

function needsInstall(packageDir) {
  return (
    !fs.existsSync(path.join(packageDir, "node_modules")) &&
    mayDeclareDependencies(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"))
  );
}

export function installPackageRootDependencies(rootDir, roots, base, env, options = {}) {
  const missing = roots.filter((root) => needsInstall(path.join(rootDir, root)));
  if (missing.length === 0) return { installed: [], links: [] };
  const log = options.log ?? writeError;
  return installPackages(rootDir, base, missing, env, {
    ...options,
    log: (line) => log(`${line}. Findings about packages and commands may be wrong.`),
    tool: "knip",
    isRootInstall: true,
  });
}

function installPackages(rootDir, base, packages, env, options) {
  const { tool, isRootInstall, renames = new Map() } = options;
  const log = options.log ?? writeError;
  if (!base.defaultBranch || base.branch !== base.defaultBranch) {
    log(
      `[warn] ${tool}: dependencies not installed: the base branch (${base.branch || "none"}) is not the repository's default branch (${base.defaultBranch || "unknown"})`,
    );
    return { installed: [], links: [] };
  }
  const baseRef = base.ref;
  const now = options.now ?? Date.now;
  const run = { deadline: now() + INSTALL_BUDGET_MS, now, isRootInstall, renames };
  const installed = [];
  const links = [];
  for (const pkg of packages) {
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
