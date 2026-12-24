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
  workspacesInLock,
} from "./package-policy.mjs";
import { writeError } from "./step-log.mjs";

const ALLOW_SETTINGS = ["allow-git", "allow-remote", "allow-file", "allow-directory"];
const PACKAGE_FILES = ["package.json", "package-lock.json"];
const INSTALL_BUDGET_MS = 120_000;
const BUDGET_USED_UP = "the dependency install time budget is used up";

export const isReachedThroughLink = (rootDir, folder) =>
  fs.realpathSync(path.join(rootDir, folder)) !== path.join(fs.realpathSync(rootDir), folder);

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
    if (files.every(Boolean)) return { texts: files.map(String), folderOnBase: folder };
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
  return { reason: "", links: [linkPath] };
}

export function linkInstalledPackages(installedDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(installedDir, { withFileTypes: true })) {
    const installed = path.join(installedDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(installed), target);
    } else if (entry.name.startsWith("@")) {
      linkInstalledPackages(installed, target);
    } else {
      fs.symlinkSync(installed, target);
    }
  }
}

export function isRealFolder(rootDir, folder) {
  const dir = path.join(rootDir, folder);
  return (
    fs.existsSync(dir) && fs.statSync(dir).isDirectory() && !isReachedThroughLink(rootDir, folder)
  );
}

export function linkPackageFolders(rootDir, folders) {
  const links = [];
  try {
    for (const { installedDir, folder } of folders) {
      const target = path.join(rootDir, folder, "node_modules");
      const isMissing =
        fs.existsSync(installedDir) && isRealFolder(rootDir, folder) && !fs.existsSync(target);
      if (!isMissing) continue;
      fs.rmSync(target, { force: true });
      links.push(target);
      linkInstalledPackages(installedDir, target);
    }
  } catch (error) {
    removeDependencyLinks(links);
    throw error;
  }
  return links;
}

function mapToFormerFolders(pkg, { folderOnBase, baseLockText, headLockText }, renames) {
  const formerFolders = new Map(workspacesInLock(headLockText).map((folder) => [folder, folder]));
  for (const workspace of workspacesInLock(baseLockText)) {
    const manifest = path.posix.join(folderOnBase, workspace, "package.json");
    const current = path.posix.dirname(
      renames.get(manifest) ?? path.posix.join(pkg, workspace, "package.json"),
    );
    if (current !== pkg && (pkg === "." || current.startsWith(`${pkg}/`))) {
      formerFolders.set(path.posix.relative(pkg, current), workspace);
    }
  }
  return formerFolders.set(".", ".");
}

function linkStagedPackages({ rootDir, stageDir }, pkg, locks, renames) {
  const formerFolders = mapToFormerFolders(pkg, locks, renames);
  describeChangedPackages(stageDir, locks, formerFolders);
  const folders = [...formerFolders].map(([current, former]) => ({
    installedDir: path.join(stageDir, former, "node_modules"),
    folder: path.posix.join(pkg, current),
  }));
  return { reason: "", links: linkPackageFolders(rootDir, folders) };
}

function stageBasePackage({ rootDir, baseRef, stageDir }, { texts, folderOnBase }, policy) {
  const [manifestText, lockText] = texts;
  const problem = manifestProblem(manifestText, policy) || lockfileProblem(lockText, policy);
  if (problem) return { reason: problem };
  fs.writeFileSync(path.join(stageDir, "package.json"), manifestText, "utf8");
  fs.writeFileSync(path.join(stageDir, "package-lock.json"), lockText, "utf8");
  if (!policy.allowRootFields) return {};
  for (const workspace of workspacesInLock(lockText)) {
    const file = path.posix.join(folderOnBase, workspace, "package.json");
    const manifest = baseFile(rootDir, baseRef, file);
    if (manifest === null) continue;
    const workspaceProblem = manifestProblem(String(manifest), policy);
    if (workspaceProblem) return { reason: `in ${workspace}, ${workspaceProblem}` };
    fs.mkdirSync(path.join(stageDir, workspace), { recursive: true });
    fs.writeFileSync(path.join(stageDir, workspace, "package.json"), manifest);
  }
  return {};
}

function describeMissingSettings(stageDir, npmEnv, run) {
  if (run.allow === undefined) {
    const left = run.deadline - run.now();
    if (left <= 0) return BUDGET_USED_UP;
    run.allow = knownAllowSettings(stageDir, npmEnv, Math.min(30_000, left));
  }
  if (run.allow === null) return "npm could not report its allow-git settings";
  const missing = ALLOW_SETTINGS.filter((key) => !run.allow?.includes(key));
  return missing.length > 0 ? `this npm does not know ${missing.join(", ")}` : "";
}

function installStagedPackages(stageDir, env, run) {
  const emptyNpmrc = path.join(stageDir, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  const npmEnv = privateCacheEnv(
    buildIsolatedNpmEnv(env, emptyNpmrc),
    path.join(env.RUNNER_TEMP, "sa-deps-npm-cache"),
  );
  const problem = describeMissingSettings(stageDir, npmEnv, run);
  if (problem) return problem;
  const remaining = run.deadline - run.now();
  if (remaining <= 0) return BUDGET_USED_UP;
  const res = spawnSync(
    "npm",
    [
      "ci",
      ...(run.isRootInstall ? [] : ["--workspaces=false"]),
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
  if (!res.error && res.status === 0) return "";
  const detail = res.error?.message || (res.stderr || "").trim().split("\n").pop() || "";
  return `npm ci failed (${detail || `exit ${String(res.status)}`})`;
}

function stageAndLink(rootDir, baseRef, pkg, env, run) {
  const pkgDir = path.join(rootDir, pkg);
  if (isReachedThroughLink(rootDir, pkg)) {
    return { reason: "the package directory is reached through a symlink" };
  }
  const linkPath = path.join(pkgDir, "node_modules");
  if (fs.existsSync(linkPath)) return { reason: "" };
  const onBase = run.isRootInstall
    ? readRootPackage(rootDir, baseRef, pkg, run.renames)
    : readUnchangedPackage(rootDir, baseRef, pkg);
  if (onBase.reason) return { reason: onBase.reason };
  if (!env.RUNNER_TEMP) return { reason: "RUNNER_TEMP is not set" };
  const stageDir = fs.mkdtempSync(path.join(env.RUNNER_TEMP, "sa-deps-"));
  const stage = { rootDir, baseRef, stageDir };
  const locks = {
    folderOnBase: onBase.folderOnBase ?? pkg,
    baseLockText: onBase.texts?.[1] ?? "",
    headLockText: readLockfile(pkgDir),
  };
  if (onBase.isNew) return linkStagedPackages(stage, pkg, locks, run.renames);
  const { reason } = stageBasePackage(stage, onBase, {
    allowRootFields: run.isRootInstall,
  });
  if (reason) return { reason };
  const failure = installStagedPackages(stageDir, env, run);
  if (failure) return { reason: failure };
  return run.isRootInstall
    ? linkStagedPackages(stage, pkg, locks, run.renames)
    : linkPackages(path.join(stageDir, "node_modules"), linkPath);
}

function readLockfile(pkgDir) {
  const lockfile = path.join(pkgDir, "package-lock.json");
  return isRegularFile(lockfile) ? fs.readFileSync(lockfile, "utf8") : "";
}

function describeChangedPackages(stageDir, { baseLockText, headLockText }, formerFolders) {
  const changed = packagesChangedInLock(baseLockText, headLockText, formerFolders);
  for (const { folder, name, ...locked } of changed) {
    const manifest = path.join(stageDir, folder, "node_modules", name, "package.json");
    const installed = isRegularFile(manifest)
      ? JSON.parse(fs.readFileSync(manifest, "utf8"))
      : { name };
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ ...installed, ...locked }));
  }
}

export function removeDependencyLinks(links) {
  for (const link of links) fs.rmSync(link, { force: true, recursive: true });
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
    const { reason, links: added = [] } =
      run.deadline - now() > 0
        ? installPackage(rootDir, baseRef, pkg, env, run)
        : { reason: BUDGET_USED_UP };
    links.push(...added);
    if (reason) {
      log(`[warn] ${tool}: dependencies of ${pkg} not installed: ${reason}`);
    } else {
      installed.push(pkg);
    }
  }
  return { installed, links };
}
