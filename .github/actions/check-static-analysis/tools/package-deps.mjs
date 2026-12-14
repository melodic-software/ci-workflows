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
const LOCK_KEY_PATTERN =
  /^node_modules\/(?:@[^/]+\/)?[^/]+(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*$/u;
const RANGE_PATTERN = /^[\w.+\-*^~<>=| ]*$/u;
const ALIAS_PATTERN =
  /^npm:(?:@[\w.\-~]+\/)?[\w.\-~]+(?:@[\w.+\-*^~<>=| ]*)?$/u;
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const REFUSED_FIELDS = [
  "overrides",
  "bundleDependencies",
  "bundledDependencies",
  "workspaces",
];
const INSTALL_BUDGET_MS = 120_000;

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
    if (!LOCK_KEY_PATTERN.test(key)) {
      return `${key} is not a node_modules path`;
    }
    const resolved = typeof entry?.resolved === "string" ? entry.resolved : "";
    if (
      !resolved.startsWith(REGISTRY_TARBALL_PREFIX) ||
      typeof entry.integrity !== "string" ||
      !entry.integrity.startsWith("sha512-")
    ) {
      return `${key} is not a public npm registry tarball with an integrity hash`;
    }
  }
  return "";
}

/**
 * Why `manifestText` cannot be installed under this policy, or `""` when every dependency
 * is a registry version range, dist-tag or `npm:` alias and no field can redirect a fetch.
 * @param {string} manifestText
 */
export function manifestProblem(manifestText) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return "package.json is not valid JSON";
  }
  if (!manifest || typeof manifest !== "object") {
    return "package.json is not an object";
  }
  for (const field of REFUSED_FIELDS) {
    if (manifest[field] !== undefined) return `package.json sets ${field}`;
  }
  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field] ?? {};
    if (typeof deps !== "object" || deps === null) {
      return `package.json ${field} is not an object`;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (
        typeof spec !== "string" ||
        !(RANGE_PATTERN.test(spec) || ALIAS_PATTERN.test(spec))
      ) {
        return `${field}.${name} is not a registry version range`;
      }
    }
  }
  return "";
}

/**
 * Point npm at a cache under the job's temp directory, so nothing a PR installs lands in a
 * cache that later jobs or runs on the same runner share.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cacheDir
 */
function privateCacheEnv(env, cacheDir) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() === "npm_config_cache") delete out[key];
  }
  out.npm_config_cache = cacheDir;
  return out;
}

/** @param {string} file */
function isRegularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Install one package's locked dependencies outside the checkout and link them in.
 * @param {string} rootDir
 * @param {string} pkg
 * @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 * @returns {{ readonly reason: string; readonly link?: string }} `reason` is `""` on success
 */
function installPackage(rootDir, pkg, env, timeoutMs) {
  try {
    return stageAndLink(rootDir, pkg, env, timeoutMs);
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * @param {string} rootDir
 * @param {string} pkg
 * @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 * @returns {{ readonly reason: string; readonly link?: string }}
 */
function stageAndLink(rootDir, pkg, env, timeoutMs) {
  const pkgDir = path.join(rootDir, pkg);
  const linkPath = path.join(pkgDir, "node_modules");
  if (fs.existsSync(linkPath)) return { reason: "" };
  if (fs.lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fs.unlinkSync(linkPath);
  }
  const manifestPath = path.join(pkgDir, "package.json");
  const lockPath = path.join(pkgDir, "package-lock.json");
  if (!isRegularFile(manifestPath) || !isRegularFile(lockPath)) {
    return {
      reason: "package.json and package-lock.json must be regular files",
    };
  }
  const manifestText = fs.readFileSync(manifestPath, "utf8");
  const lockText = fs.readFileSync(lockPath, "utf8");
  const problem = manifestProblem(manifestText) || lockfileProblem(lockText);
  if (problem) return { reason: problem };
  const stageRoot = env.RUNNER_TEMP || os.tmpdir();
  const stageDir = fs.mkdtempSync(path.join(stageRoot, "sa-deps-"));
  fs.writeFileSync(path.join(stageDir, "package.json"), manifestText, "utf8");
  fs.writeFileSync(path.join(stageDir, "package-lock.json"), lockText, "utf8");
  const emptyNpmrc = path.join(stageDir, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  const res = spawnSync(
    "npm",
    [
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-timeout=30000",
      "--fetch-retries=1",
      "--allow-git=none",
      "--allow-remote=none",
      "--allow-file=none",
      "--allow-directory=none",
    ],
    {
      cwd: stageDir,
      env: privateCacheEnv(
        buildIsolatedNpmEnv(env, emptyNpmrc),
        path.join(stageRoot, "sa-deps-npm-cache"),
      ),
      encoding: "utf8",
      timeout: timeoutMs,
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
  if (!fs.existsSync(staged)) return { reason: "" };
  fs.symlinkSync(staged, linkPath, "junction");
  return { reason: "", link: linkPath };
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
 * shared time budget. Changed files that no longer exist select nothing. A package that
 * cannot be installed is reported and left as it was, so its imports stay unresolved
 * exactly as without this step. Pass the returned `links` to {@link removeDependencyLinks}
 * once the scans are done.
 * @param {string} rootDir
 * @param {readonly string[]} changedFiles
 * @param {NodeJS.ProcessEnv} env
 * @param {{ readonly log?: (line: string) => void; readonly now?: () => number }} [options]
 * @returns {{ installed: string[]; links: string[] }} the packages whose dependencies are
 *   now installed, and the links created for them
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
  /** @type {string[]} */
  const links = [];
  const present = changedFiles.filter((p) =>
    fs.existsSync(path.join(rootDir, p)),
  );
  for (const pkg of touchedNpmPackages(rootDir, present)) {
    const remaining = deadline - now();
    const { reason, link } =
      remaining > 0
        ? installPackage(rootDir, pkg, env, remaining)
        : { reason: "the dependency install time budget is used up" };
    if (link) links.push(link);
    if (reason) {
      log(`[warn] biome: dependencies of ${pkg} not installed: ${reason}`);
    } else {
      installed.push(pkg);
    }
  }
  return { installed, links };
}
