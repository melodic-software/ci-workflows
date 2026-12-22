import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const ALLOWED_KEYS = new Set([
  "add-local-bin",
  "node",
  "npm-cache",
  "npm-cache-key",
  "npm-cache-path",
  "npm-cache-restore-prefix",
  "npm-ci-dirs",
  "npm-lock-files",
  "pip-cache",
  "pip-cache-key",
  "pip-cache-path",
  "pip-cache-restore-prefix",
  "pip-only-binary",
  "pip-require-hashes",
  "pip-requirements",
  "playwright",
  "playwright-browser",
  "playwright-cache-key",
  "playwright-cache-path",
  "playwright-cache-restore-prefix",
  "playwright-installer",
  "playwright-lock-files",
  "playwright-only-shell",
  "python",
  "python-version",
]);

const BROWSER_RE = /^[a-z0-9-]+$/u;
const INSTALLER_MODES = new Set(["none", "node", "python"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRawOptions(optionsJson) {
  let parsed = {};
  if (optionsJson?.trim()) {
    try {
      parsed = JSON.parse(optionsJson);
    } catch {
      throw new Error("setup-ci-toolchains: options-json must be valid JSON");
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error("setup-ci-toolchains: options-json must be a JSON object");
  }
  const unknown = Object.keys(parsed).filter((k) => !ALLOWED_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `setup-ci-toolchains: unsupported options-json key(s): ${unknown.join(", ")}`,
    );
  }
  return parsed;
}

function parseStringArray(value, label) {
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    !value.every((v) => typeof v === "string" && v.length > 0)
  ) {
    throw new Error(
      `setup-ci-toolchains: ${label} must be an array of non-empty strings`,
    );
  }
  return value;
}

export function parseToolchains(raw) {
  return new Set(
    String(raw ?? "")
      .split(/[,\s]+/u)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function hashFilesDigest(files, cwd = process.cwd()) {
  const hash = createHash("sha256");
  const sorted = [...new Set(files)].sort();
  let hashedCount = 0;
  for (const rel of sorted) {
    const full = path.resolve(cwd, rel);
    if (!existsSync(full)) continue;
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(full));
    hash.update("\0");
    hashedCount += 1;
  }
  if (hashedCount === 0) hash.update("empty");
  return hash.digest("hex").slice(0, 16);
}

function resolveCacheSpec({
  enabled,
  prefix,
  explicitKey,
  explicitRestorePrefix,
  explicitPath,
  defaultPath,
  hashFiles,
  runnerOs,
  runnerArch,
  cwd,
}) {
  if (!enabled) {
    return {
      skip: "true",
      cachePath: defaultPath,
      key: "",
      restorePrefix: "",
    };
  }
  const restorePrefix =
    explicitRestorePrefix || `${prefix}-${runnerOs}-${runnerArch}-`;
  const key =
    explicitKey || `${restorePrefix}${hashFilesDigest(hashFiles, cwd)}`;
  return {
    skip: "false",
    cachePath: explicitPath || defaultPath,
    key,
    restorePrefix,
  };
}

function validatePlaywrightOptions(parsed) {
  const browser = String(parsed["playwright-browser"] ?? "chromium");
  if (!BROWSER_RE.test(browser)) {
    throw new Error(
      `setup-ci-toolchains: invalid playwright-browser '${browser}'`,
    );
  }
  const installer = String(parsed["playwright-installer"] ?? "none");
  if (!INSTALLER_MODES.has(installer)) {
    throw new Error(
      `setup-ci-toolchains: playwright-installer must be none, node, or python (got '${installer}')`,
    );
  }
  return {
    browser,
    installer,
    onlyShell: Boolean(parsed["playwright-only-shell"] ?? true),
  };
}

function resolveFeatureFlags({
  parsed,
  tcSet,
  pythonVersionFile,
  pythonVersion,
  npmLockFiles,
  npmCiDirs,
  pipRequirements,
  pwInstaller,
}) {
  const enablePython = Boolean(
    parsed.python ??
      (Boolean(pythonVersionFile) ||
        Boolean(pythonVersion) ||
        tcSet.has("python") ||
        pipRequirements.length > 0),
  );
  const enableNpmCache = Boolean(
    parsed["npm-cache"] ??
      (Boolean(parsed["npm-cache-key"]) ||
        npmLockFiles.length > 0 ||
        npmCiDirs.length > 0),
  );
  const enablePipCache = Boolean(
    parsed["pip-cache"] ??
      (Boolean(parsed["pip-cache-key"]) || pipRequirements.length > 0),
  );
  const enablePlaywright = Boolean(
    parsed.playwright ??
      (tcSet.has("playwright") ||
        Boolean(parsed["playwright-cache-key"]) ||
        pwInstaller !== "none"),
  );
  return { enablePython, enableNpmCache, enablePipCache, enablePlaywright };
}

function collectResolvedToolchains({
  parsedNode,
  enablePython,
  enablePlaywright,
  tcSet,
}) {
  const list = [];
  if (parsedNode ?? true) list.push("node");
  if (enablePython) list.push("python");
  if (enablePlaywright) list.push("playwright");
  for (const extra of tcSet) {
    if (!list.includes(extra)) list.push(extra);
  }
  return list;
}

export function resolveCacheEventPolicy({
  eventName = "",
  githubRef = "",
  defaultBranch = "",
}) {
  const isPrEvent = eventName.startsWith("pull_request");
  const isDefaultBranch =
    defaultBranch !== "" && githubRef === `refs/heads/${defaultBranch}`;
  const allowRestore =
    eventName === "pull_request" ||
    eventName === "merge_group" ||
    eventName === "schedule" ||
    (!isPrEvent && isDefaultBranch);
  const allowSave = !isPrEvent && (eventName === "schedule" || isDefaultBranch);
  return { allowRestore, allowSave };
}

function cacheGateFlag(allowed, cacheSpec) {
  return allowed && cacheSpec.skip !== "true" ? "true" : "false";
}

function buildCacheOutputs(cachePolicy, caches) {
  const outputs = {};
  for (const [name, spec] of Object.entries(caches)) {
    outputs[`skip-${name}-cache`] = spec.skip;
    outputs[`should-restore-${name}-cache`] = cacheGateFlag(
      cachePolicy.allowRestore,
      spec,
    );
    outputs[`should-save-${name}-cache`] = cacheGateFlag(
      cachePolicy.allowSave,
      spec,
    );
    outputs[`${name}-cache-path`] = spec.cachePath;
    outputs[`${name}-cache-key`] = spec.key;
    outputs[`${name}-restore-prefix`] = spec.restorePrefix;
  }
  return outputs;
}

export function buildToolchainPlan({
  nodeVersionFile = "",
  pythonVersionFile = "",
  toolchainsRaw = "",
  optionsJson = "{}",
  runnerOs = "Linux",
  runnerArch = "X64",
  eventName = "",
  githubRef = "",
  defaultBranch = "",
  cwd = process.cwd(),
}) {
  const parsed = parseRawOptions(optionsJson);
  const tcSet = parseToolchains(toolchainsRaw);
  const npmLockFiles = parseStringArray(
    parsed["npm-lock-files"],
    "npm-lock-files",
  );
  const npmCiDirs = parseStringArray(parsed["npm-ci-dirs"], "npm-ci-dirs");
  const pipRequirements = parseStringArray(
    parsed["pip-requirements"],
    "pip-requirements",
  );
  const pwLockFiles = parseStringArray(
    parsed["playwright-lock-files"],
    "playwright-lock-files",
  );
  const pwOpts = validatePlaywrightOptions(parsed);
  const pythonVersion = String(parsed["python-version"] ?? "");
  const flags = resolveFeatureFlags({
    parsed,
    tcSet,
    pythonVersionFile,
    pythonVersion,
    npmLockFiles,
    npmCiDirs,
    pipRequirements,
    pwInstaller: pwOpts.installer,
  });

  const npmCache = resolveCacheSpec({
    enabled: flags.enableNpmCache,
    prefix: "npm",
    explicitKey: String(parsed["npm-cache-key"] ?? ""),
    explicitRestorePrefix: String(parsed["npm-cache-restore-prefix"] ?? ""),
    explicitPath: String(parsed["npm-cache-path"] ?? ""),
    defaultPath: "~/.npm",
    hashFiles: [nodeVersionFile, ...npmLockFiles].filter(Boolean),
    runnerOs,
    runnerArch,
    cwd,
  });
  const pipCache = resolveCacheSpec({
    enabled: flags.enablePipCache,
    prefix: "pip",
    explicitKey: String(parsed["pip-cache-key"] ?? ""),
    explicitRestorePrefix: String(parsed["pip-cache-restore-prefix"] ?? ""),
    explicitPath: String(parsed["pip-cache-path"] ?? ""),
    defaultPath: "~/.cache/pip",
    hashFiles: [pythonVersionFile, ...pipRequirements].filter(Boolean),
    runnerOs,
    runnerArch,
    cwd,
  });
  const pwCache = resolveCacheSpec({
    enabled: flags.enablePlaywright,
    prefix: `playwright-${pwOpts.browser}`,
    explicitKey: String(parsed["playwright-cache-key"] ?? ""),
    explicitRestorePrefix: String(
      parsed["playwright-cache-restore-prefix"] ?? "",
    ),
    explicitPath: String(parsed["playwright-cache-path"] ?? ""),
    defaultPath: "~/.cache/ms-playwright",
    hashFiles: pwLockFiles,
    runnerOs,
    runnerArch,
    cwd,
  });
  const resolvedList = collectResolvedToolchains({
    parsedNode: parsed.node,
    enablePython: flags.enablePython,
    enablePlaywright: flags.enablePlaywright,
    tcSet,
  });

  const installPlan = {
    npmCiDirs,
    pipRequirements,
    pipRequireHashes: Boolean(parsed["pip-require-hashes"] ?? true),
    pipOnlyBinary: Boolean(parsed["pip-only-binary"] ?? true),
    playwrightEnabled: flags.enablePlaywright,
    playwrightBrowser: pwOpts.browser,
    playwrightOnlyShell: pwOpts.onlyShell,
    playwrightInstaller: pwOpts.installer,
    addLocalBin: Boolean(parsed["add-local-bin"] ?? true),
  };

  const cachePolicy = resolveCacheEventPolicy({
    eventName,
    githubRef,
    defaultBranch,
  });

  return {
    "setup-python": flags.enablePython ? "true" : "false",
    "python-version": pythonVersion,
    "python-version-file": pythonVersion ? "" : pythonVersionFile,
    ...buildCacheOutputs(cachePolicy, {
      npm: npmCache,
      pip: pipCache,
      playwright: pwCache,
    }),
    "resolved-toolchains": resolvedList.join(","),
    "install-plan-json": JSON.stringify(installPlan),
  };
}

export function main(env = process.env) {
  try {
    const plan = buildToolchainPlan({
      nodeVersionFile: env.NODE_VERSION_FILE ?? "",
      pythonVersionFile: env.PYTHON_VERSION_FILE ?? "",
      toolchainsRaw: env.TOOLCHAINS ?? "",
      optionsJson: env.OPTIONS_JSON ?? "{}",
      runnerOs: env.RUNNER_OS || "Linux",
      runnerArch: env.RUNNER_ARCH || "X64",
      eventName: env.EVENT_NAME || env.GITHUB_EVENT_NAME || "",
      githubRef: env.GITHUB_REF || "",
      defaultBranch: env.DEFAULT_BRANCH || "",
    });
    if (env.GITHUB_OUTPUT) {
      const lines = Object.entries(plan).map(([k, v]) => `${k}=${v}`);
      appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`::error::${msg}\n`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(main());
}
