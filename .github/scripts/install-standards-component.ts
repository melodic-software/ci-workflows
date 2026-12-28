import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const NPM_CI_ARGS =
  "ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund --fetch-retries=8 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=60000".split(
    " ",
  );
const TIMED_OUT = 124;
const DEFAULT_TIMEOUT_SECONDS = 150;
const LOCK_TIMEOUT_MS = 120_000;
const LOCK_POLL_MS = 50;

interface InstallResult {
  readonly problem?: string;
}

interface StandardsComponent {
  readonly standardsRoot: string;
  readonly component: string;
  readonly entry: string;
  readonly timeoutSeconds?: number;
}

function resolveCacheRoot(): string {
  const explicit = process.env.STANDARDS_COMPONENT_CACHE_DIR?.trim();
  if (explicit) return explicit;
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  return runnerTemp ? path.join(runnerTemp, "standards-components") : "";
}

function tryAcquireLock(lockDir: string): boolean {
  try {
    fs.mkdirSync(lockDir, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function reclaimStaleLock(lockDir: string): boolean {
  try {
    if (Date.now() - fs.statSync(lockDir).mtimeMs <= LOCK_TIMEOUT_MS) return false;
    fs.rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function withDirectoryLock<T>(lockDir: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!tryAcquireLock(lockDir)) {
    if (reclaimStaleLock(lockDir)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for cache lock ${lockDir}`);
    }
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function linkCachedModules(cachedNodeModules: string, targetDir: string): void {
  const targetNodeModules = path.join(targetDir, "node_modules");
  if (fs.existsSync(targetNodeModules)) return;
  try {
    fs.symlinkSync(cachedNodeModules, targetNodeModules, "junction");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function runNpmCi(
  prefixDir: string,
  component: string,
  timeoutSeconds: number,
): Promise<InstallResult> {
  const limit = String(timeoutSeconds);
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  const env = { ...process.env };
  if (runnerTemp && !env.npm_config_cache) {
    env.npm_config_cache = path.join(runnerTemp, "ci-workflows-release-cache", "npm-cache");
    fs.mkdirSync(env.npm_config_cache, { recursive: true });
  }
  try {
    await execFileAsync(
      "timeout",
      ["--kill-after=10", limit, "npm", ...NPM_CI_ARGS, "--prefix", prefixDir],
      { encoding: "utf8", env },
    );
    return {};
  } catch (error) {
    const { code, stderr = "" } = error as { code?: number | string; stderr?: string };
    const cause =
      code === TIMED_OUT ? `no result within ${limit} s ${stderr}` : stderr || String(error);
    return {
      problem: `npm ci failed in standards components/${component}: ${cause.trim()}`,
    };
  }
}

function pruneStaleComponentEntries(
  cacheRoot: string,
  safeComponent: string,
  currentName: string,
): void {
  const stalePrefix = `${safeComponent}-`;
  for (const entry of fs.readdirSync(cacheRoot)) {
    if (entry.startsWith(stalePrefix) && entry !== currentName && !entry.endsWith(".lock")) {
      fs.rmSync(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  }
}

async function installViaCache(
  directory: string,
  component: string,
  timeoutSeconds: number,
  cacheRoot: string,
): Promise<InstallResult | null> {
  const pkgPath = path.join(directory, "package.json");
  const lockPath = path.join(directory, "package-lock.json");
  if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) {
    return null;
  }
  const lockHash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(lockPath))
    .digest("hex")
    .slice(0, 16);
  const safeComponent = component.replace(/[^a-zA-Z0-9._-]/gu, "_");
  const cacheDir = path.join(cacheRoot, `${safeComponent}-${lockHash}`);
  const cachedModules = path.join(cacheDir, "node_modules");
  const readyMarker = path.join(cacheDir, ".ready");

  if (fs.existsSync(readyMarker) && fs.existsSync(cachedModules)) {
    linkCachedModules(cachedModules, directory);
    return {};
  }

  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  return withDirectoryLock(path.join(cacheRoot, `${safeComponent}-${lockHash}.lock`), async () => {
    if (fs.existsSync(readyMarker) && fs.existsSync(cachedModules)) {
      linkCachedModules(cachedModules, directory);
      return {};
    }
    const stagingDir = fs.mkdtempSync(path.join(cacheRoot, `.staging-${safeComponent}-`));
    try {
      fs.copyFileSync(pkgPath, path.join(stagingDir, "package.json"));
      fs.copyFileSync(lockPath, path.join(stagingDir, "package-lock.json"));
      const installResult = await runNpmCi(stagingDir, component, timeoutSeconds);
      if (installResult.problem !== undefined) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        return installResult;
      }
      fs.writeFileSync(path.join(stagingDir, ".ready"), "ok\n", "utf8");
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.renameSync(stagingDir, cacheDir);
      pruneStaleComponentEntries(cacheRoot, safeComponent, path.basename(cacheDir));
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      return {
        problem: `npm ci failed in standards components/${component}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    linkCachedModules(cachedModules, directory);
    return {};
  });
}

export async function installStandardsComponent({
  standardsRoot,
  component,
  entry,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
}: StandardsComponent): Promise<InstallResult> {
  const directory = path.join(standardsRoot, "components", component);
  if (standardsRoot === "" || !fs.existsSync(path.join(directory, entry))) {
    return {
      problem: `components/${component}/${entry} is missing from the melodic-software/standards checkout; check out a ref that ships it`,
    };
  }
  if (fs.existsSync(path.join(directory, "node_modules"))) {
    return {};
  }
  const cacheRoot = resolveCacheRoot();
  if (cacheRoot !== "") {
    const cachedResult = await installViaCache(directory, component, timeoutSeconds, cacheRoot);
    if (cachedResult !== null) return cachedResult;
  }
  return runNpmCi(directory, component, timeoutSeconds);
}
