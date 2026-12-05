#!/usr/bin/env node
/**
 * Fleet-safe static-analysis ratchet runner for `factory-checks.yml`.
 * Supports `osv-scanner`, `biome` (including `plugins/` when present), 22-family `ruff`, `knip`,
 * and `vulture`, delegating finding normalization and shrinking-ratchet evaluation to `factory-core`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateStaticAnalysisRatchet,
  normalizeFindingPath,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseVultureTextFindings,
  STATIC_ANALYSIS_TOOLS,
} from "../../../packages/factory-core/src/slices/checks/index.mjs";

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const PINNED_BIOME_VERSION = "2.6.9";
const PINNED_RUFF_VERSION = "0.16.10";
const PINNED_VULTURE_VERSION = "2.16";
const PINNED_KNIP_VERSION = "6.49.0";

const SKIP_DIRS_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__|__pycache__|\.venv|\.git)\//u;
const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|uv\.lock|poetry\.lock|requirements[^/]*\.txt|packages\.lock\.json|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|build\.gradle(?:\.kts)?)$/u;
const JS_TS_PATTERN = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u;
const PY_PATTERN = /\.py$/u;

/**
 * List tracked repository files via `git ls-files -z`, falling back to a recursive walk.
 * @param {string} rootDir
 * @returns {string[]}
 */
function listRepoFiles(rootDir) {
  const res = spawnSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status === 0 && res.stdout) {
    return res.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0 && fs.existsSync(path.join(rootDir, p)));
  }
  /** @type {string[]} */
  const out = [];
  /** @param {string} relDir */
  const walk = (relDir) => {
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (SKIP_DIRS_PATTERN.test(`${rel}/`)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk("");
  return out;
}

/**
 * Resolve `rawBaseRef` preferring the fetched remote-tracking ref (`refs/remotes/origin/<ref>`)
 * before bare `<ref>` so detached PR checkouts compare against the fetched base branch.
 * @param {string} rootDir
 * @param {string} rawBaseRef
 * @returns {string}
 */
export function resolveGitBaseRef(rootDir, rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  const candidates = trimmed.startsWith("refs/")
    ? [trimmed]
    : [`refs/remotes/origin/${trimmed}`, `origin/${trimmed}`, trimmed];
  for (const candidate of candidates) {
    const check = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      { cwd: rootDir, stdio: "ignore" },
    );
    if (check.status === 0) return candidate;
  }
  return "";
}

/**
 * Return changed file paths relative to `resolvedBaseRef`, or `null` if unset/unresolvable.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @returns {string[] | null}
 */
function listChangedFiles(rootDir, resolvedBaseRef) {
  if (!resolvedBaseRef) return null;
  const diff = spawnSync(
    "git",
    ["diff", "--name-only", "-z", resolvedBaseRef],
    {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (diff.status !== 0 || !diff.stdout) return null;
  return diff.stdout
    .toString("utf8")
    .split("\0")
    .map((entry) => normalizeFindingPath(entry))
    .filter((entry) => entry.length > 0);
}

/**
 * Check whether an executable exists on `PATH` using `env`.
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function hasCommand(name, env = process.env) {
  const res = spawnSync(
    "bash",
    ["-c", 'command -v "$1" >/dev/null 2>&1', "_", name],
    { stdio: "ignore", env },
  );
  return res.status === 0;
}

/**
 * Resolve a trusted npm CLI binary strictly outside the PR checkout (never executes `<rootDir>/node_modules/.bin/*`
 * and never reads PR-controlled `.npmrc`).
 * @param {string} binName
 * @param {string} pkgSpec
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {readonly string[]}
 */
function resolveTrustedNpmBinary(binName, pkgSpec, env = process.env) {
  if (hasCommand(binName, env)) return [binName];
  const baseCache = path.join(
    env.RUNNER_TEMP || os.tmpdir(),
    "factory-sa-tools",
    `${binName}-${pkgSpec.replace(/[^a-zA-Z0-9._-]/gu, "_")}`,
  );
  const binPath = path.join(baseCache, "node_modules", ".bin", binName);
  if (fs.existsSync(binPath)) return [binPath];
  fs.mkdirSync(baseCache, { recursive: true, mode: 0o700 });
  const emptyNpmrc = path.join(baseCache, "empty.npmrc");
  fs.writeFileSync(emptyNpmrc, "", { encoding: "utf8", mode: 0o600 });
  /** @type {NodeJS.ProcessEnv} */
  const installEnv = { ...env };
  delete installEnv.NPM_CONFIG_GLOBALCONFIG;
  delete installEnv.npm_config_globalconfig;
  installEnv.NPM_CONFIG_USERCONFIG = emptyNpmrc;
  installEnv.npm_config_userconfig = emptyNpmrc;
  installEnv.NPM_CONFIG_IGNORE_SCRIPTS = "true";
  installEnv.npm_config_ignore_scripts = "true";
  const installRes = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      baseCache,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      pkgSpec,
    ],
    { cwd: baseCache, env: installEnv, encoding: "utf8" },
  );
  if (installRes.error || installRes.status !== 0 || !fs.existsSync(binPath)) {
    throw new Error(
      `Failed to provision trusted ${pkgSpec}: ${installRes.error?.message || (installRes.stderr || "").trim() || `exit ${String(installRes.status)}`}`,
    );
  }
  return [binPath];
}

/**
 * Validate scanner process completion and fail closed on spawn errors, signals, or unexpected exit codes.
 * @param {string} tool
 * @param {import("node:child_process").SpawnSyncReturns<string>} res
 * @param {readonly number[]} allowedExitCodes
 */
function assertProcessSucceeded(tool, res, allowedExitCodes) {
  if (res.error) {
    throw new Error(`${tool} failed to execute: ${res.error.message}`);
  }
  if (res.signal) {
    throw new Error(`${tool} terminated by signal ${res.signal}`);
  }
  if (res.status === null || !allowedExitCodes.includes(res.status)) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
    throw new Error(
      `${tool} exited unexpectedly with status ${String(res.status)}${detail ? `: ${detail}` : ""}`,
    );
  }
}

/**
 * Parse required JSON payload from scanner output, failing closed on empty or malformed JSON.
 * @param {string} tool
 * @param {string} text
 * @param {"object" | "array"} expectedKind
 */
function assertValidJsonPayload(tool, text, expectedKind) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    throw new Error(`${tool} produced empty output instead of valid JSON`);
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const startIdx = trimmed.search(/[{[]/u);
    if (startIdx > 0) {
      try {
        parsed = JSON.parse(trimmed.slice(startIdx));
      } catch {
        throw new Error(`${tool} produced malformed JSON output`);
      }
    } else {
      throw new Error(`${tool} produced malformed JSON output`);
    }
  }
  const okKind =
    expectedKind === "array"
      ? Array.isArray(parsed)
      : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  if (!okKind) {
    throw new Error(`${tool} produced unexpected JSON root type`);
  }
}

/**
 * Load optional tool ceiling / mode overrides from `.github/static-analysis-ratchets.json`.
 * @param {string} rootDir
 * @param {string} configPath
 * @param {string} tool
 */
function loadRatchetConfig(rootDir, configPath, tool) {
  const abs = path.resolve(rootDir, configPath);
  if (!fs.existsSync(abs)) return {};
  const parsed = JSON.parse(fs.readFileSync(abs, "utf8"));
  const entry = parsed?.tools?.[tool];
  if (!entry || typeof entry !== "object") return {};
  return {
    maxFindings:
      typeof entry.maxFindings === "number" ? entry.maxFindings : undefined,
    mode:
      entry.mode === "enforcing" ||
      entry.mode === "advisory" ||
      entry.mode === "auto"
        ? entry.mode
        : undefined,
  };
}

/**
 * Materialize `resolvedBaseRef` snapshots of `files` into a temporary directory.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 */
function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-sa-base-"));
  /** @type {string[]} */
  const staged = [];
  for (const rel of files) {
    const res = spawnSync("git", ["show", `${resolvedBaseRef}:${rel}`], {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.status !== 0 || !res.stdout) continue;
    const dest = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, res.stdout);
    staged.push(rel);
  }
  return { tmpDir, staged };
}

/**
 * List tracked files present on `resolvedBaseRef` matching `predicate`.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {(relPath: string) => boolean} predicate
 * @returns {string[]}
 */
function listBaseTreeFiles(rootDir, resolvedBaseRef, predicate) {
  const res = spawnSync(
    "git",
    ["ls-tree", "-r", "--name-only", "-z", resolvedBaseRef],
    { cwd: rootDir, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0 && !SKIP_DIRS_PATTERN.test(p) && predicate(p));
}

/**
 * Resolve `biome` trusted command and config path.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function resolveBiomeInvocation(rootDir, standardsDir, env) {
  const cmd = resolveTrustedNpmBinary(
    "biome",
    `@biomejs/biome@${PINNED_BIOME_VERSION}`,
    env,
  );
  const candidates = [
    path.join(rootDir, "biome.json"),
    path.join(rootDir, "biome.jsonc"),
    standardsDir
      ? path.join(standardsDir, "components", "biome", "biome.json")
      : "",
  ].filter(Boolean);
  const configPath = candidates.find((p) => fs.existsSync(p)) ?? "";
  return { cmd, configPath };
}

/**
 * Resolve `ruff` trusted command and 22-family config path.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = hasCommand("ruff", env)
    ? ["ruff"]
    : ["uvx", `ruff@${PINNED_RUFF_VERSION}`];
  const repoRuff = path.join(rootDir, "ruff.toml");
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  const hasPyprojectRuff =
    fs.existsSync(repoPyproject) &&
    /\[tool\.ruff\b/u.test(fs.readFileSync(repoPyproject, "utf8"));
  const standardsRuff = standardsDir
    ? path.join(standardsDir, "ruff.toml")
    : "";
  const configPath = fs.existsSync(repoRuff)
    ? repoRuff
    : hasPyprojectRuff
      ? repoPyproject
      : standardsRuff && fs.existsSync(standardsRuff)
        ? standardsRuff
        : "";
  return { cmd, configPath };
}

/**
 * Execute `biome check --reporter=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runBiome(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--reporter=json"];
  if (inv.configPath) args.push(`--config-path=${inv.configPath}`);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("biome", res, [0, 1]);
  assertValidJsonPayload("biome", res.stdout || "", "object");
  return parseBiomeJsonFindings(res.stdout || "", cwd);
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runRuff(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--output-format=json"];
  if (inv.configPath) args.push("--config", inv.configPath);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("ruff", res, [0, 1]);
  assertValidJsonPayload("ruff", res.stdout || "", "array");
  return parseRuffJsonFindings(res.stdout || "", cwd);
}

/**
 * Execute `vulture --min-confidence 80` over `targets` in `cwd`, failing closed on execution errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {NodeJS.ProcessEnv} env
 */
function runVulture(cwd, targets, env) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("vulture", env)
    ? ["vulture"]
    : ["uvx", `vulture@${PINNED_VULTURE_VERSION}`];
  const args = [
    ...cmd.slice(1),
    "--min-confidence",
    "80",
    "--exclude",
    ".git,node_modules,fixtures,testdata,__pycache__,.venv,vendor",
    ...targets,
  ];
  const res = spawnSync(cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("vulture", res, [0, 3]);
  const findings = parseVultureTextFindings(res.stdout || "", cwd);
  if (res.status === 3 && findings.length === 0) {
    throw new Error("vulture exited 3 without parseable findings");
  }
  return findings;
}

/**
 * Execute trusted `knip --reporter json` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function runKnip(cwd, env) {
  const cmd = resolveTrustedNpmBinary(
    "knip",
    `knip@${PINNED_KNIP_VERSION}`,
    env,
  );
  const res = spawnSync(cmd[0], [...cmd.slice(1), "--reporter", "json"], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("knip", res, [0, 1]);
  assertValidJsonPayload("knip", res.stdout || "", "object");
  return parseKnipJsonFindings(res.stdout || "", cwd);
}

/**
 * Resolve preinstalled or checksum+SLSA-verified `osv-scanner` binary path once per run.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveOsvBinary(env) {
  return execFileSync("bash", [path.join(ACTION_DIR, "install-osv.sh")], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/**
 * Execute `osv-scanner scan source --format=json` using the resolved binary.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {string} binary
 */
function runOsvScanner(cwd, env, binary) {
  const outFile = path.join(
    os.tmpdir(),
    `factory-osv-${String(process.pid)}-${String(Date.now())}.json`,
  );
  try {
    const res = spawnSync(
      binary,
      [
        "scan",
        "source",
        "--format=json",
        `--output-file=${outFile}`,
        "-r",
        ".",
      ],
      { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assertProcessSucceeded("osv-scanner", res, [0, 1, 128]);
    if (res.status === 128) return [];
    const jsonText = fs.existsSync(outFile)
      ? fs.readFileSync(outFile, "utf8")
      : "";
    assertValidJsonPayload("osv-scanner", jsonText, "object");
    const findings = parseOsvJsonFindings(jsonText, cwd);
    if (res.status === 1 && findings.length === 0) {
      throw new Error(
        "osv-scanner exited 1 without parseable vulnerability findings",
      );
    }
    return findings;
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

/**
 * Return true when `rootDir` declares an explicit Knip configuration.
 * @param {string} rootDir
 * @returns {boolean}
 */
function hasExplicitKnipConfig(rootDir) {
  if (
    [
      "knip.json",
      "knip.jsonc",
      "knip.config.js",
      "knip.config.mjs",
      "knip.config.cjs",
      "knip.config.ts",
    ].some((name) => fs.existsSync(path.join(rootDir, name)))
  ) {
    return true;
  }
  const pkgPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return Boolean(pkg && typeof pkg === "object" && "knip" in pkg);
  } catch {
    return false;
  }
}

/**
 * Run a static-analysis tool check with shrinking-ratchet evaluation against `rootDir`.
 * @param {{
 *   readonly tool: "osv-scanner" | "biome" | "ruff" | "knip" | "vulture";
 *   readonly rootDir?: string;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly baseRef?: string;
 *   readonly standardsDir?: string;
 *   readonly includePlugins?: boolean;
 *   readonly ratchetConfig?: string;
 *   readonly env?: NodeJS.ProcessEnv;
 * }} opts
 */
export function runStaticAnalysisCheck(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const env = opts.env || process.env;
  const tool = opts.tool;
  const ratchetCfg = loadRatchetConfig(
    rootDir,
    opts.ratchetConfig || ".github/static-analysis-ratchets.json",
    tool,
  );
  const explicitCallerMode =
    opts.mode === "enforcing" || opts.mode === "advisory"
      ? opts.mode
      : undefined;
  const mode = explicitCallerMode ?? ratchetCfg.mode ?? "auto";
  const maxFindings = ratchetCfg.maxFindings;
  const resolvedBaseRef = resolveGitBaseRef(rootDir, opts.baseRef || "");
  const standardsDir = (opts.standardsDir || "").trim();
  const includePlugins = opts.includePlugins !== false;

  const repoFiles = listRepoFiles(rootDir).filter(
    (p) => !SKIP_DIRS_PATTERN.test(p),
  );
  const changedAll = listChangedFiles(rootDir, resolvedBaseRef);

  if (tool === "osv-scanner") {
    const lockfiles = repoFiles.filter((p) => LOCKFILE_PATTERN.test(p));
    if (lockfiles.length === 0) {
      return evaluateStaticAnalysisRatchet({
        tool,
        findings: [],
        mode,
        skippedReason: "No dependency lockfiles or manifests found",
      });
    }
    const osvBinary = resolveOsvBinary(env);
    const findings = runOsvScanner(rootDir, env, osvBinary);
    let baseFindings;
    const changedLocks = changedAll
      ? changedAll.filter((p) => LOCKFILE_PATTERN.test(p))
      : undefined;
    if (resolvedBaseRef) {
      const baseLockfiles = listBaseTreeFiles(rootDir, resolvedBaseRef, (p) =>
        LOCKFILE_PATTERN.test(p),
      );
      if (baseLockfiles.length === 0) {
        baseFindings = [];
      } else {
        const { tmpDir, staged } = stageBaseSnapshots(
          rootDir,
          resolvedBaseRef,
          baseLockfiles,
        );
        try {
          baseFindings =
            staged.length > 0 ? runOsvScanner(tmpDir, env, osvBinary) : [];
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
    return evaluateStaticAnalysisRatchet({
      tool,
      findings,
      ...(baseFindings !== undefined ? { baseFindings } : {}),
      ...(changedLocks ? { changedFiles: changedLocks } : {}),
      ...(maxFindings !== undefined ? { maxFindings } : {}),
      mode,
    });
  }

  if (tool === "knip") {
    const pkgPath = path.join(rootDir, "package.json");
    const jsFiles = repoFiles.filter((p) => JS_TS_PATTERN.test(p));
    if (!fs.existsSync(pkgPath) || jsFiles.length === 0) {
      return evaluateStaticAnalysisRatchet({
        tool,
        findings: [],
        mode,
        skippedReason: "No package.json with JS/TS source files found",
      });
    }
    const configured = hasExplicitKnipConfig(rootDir);
    if (!configured && mode === "auto" && maxFindings === undefined) {
      return evaluateStaticAnalysisRatchet({
        tool,
        findings: [],
        mode,
        skippedReason:
          "No explicit knip config (knip.json/package.json#knip) or ratchet ceiling found",
      });
    }
    const findings = runKnip(rootDir, env);
    const changedJs = changedAll
      ? changedAll.filter((p) => JS_TS_PATTERN.test(p))
      : undefined;
    let baseFindings;
    if (resolvedBaseRef) {
      const baseTreeFiles = listBaseTreeFiles(
        rootDir,
        resolvedBaseRef,
        () => true,
      );
      const { tmpDir, staged } = stageBaseSnapshots(
        rootDir,
        resolvedBaseRef,
        baseTreeFiles,
      );
      try {
        baseFindings =
          staged.length > 0 && fs.existsSync(path.join(tmpDir, "package.json"))
            ? runKnip(tmpDir, env)
            : [];
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
    return evaluateStaticAnalysisRatchet({
      tool,
      findings,
      ...(baseFindings !== undefined ? { baseFindings } : {}),
      ...(changedJs ? { changedFiles: changedJs } : {}),
      ...(maxFindings !== undefined ? { maxFindings } : {}),
      mode,
    });
  }

  const isPyTool = tool === "ruff" || tool === "vulture";
  const matchingFiles = repoFiles.filter((p) =>
    isPyTool ? PY_PATTERN.test(p) : JS_TS_PATTERN.test(p),
  );
  if (matchingFiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      mode,
      skippedReason: isPyTool
        ? "No Python files found"
        : "No JS/TS files found",
    });
  }

  const changedMatching = changedAll
    ? changedAll.filter(
        (p) =>
          !SKIP_DIRS_PATTERN.test(p) &&
          (isPyTool ? PY_PATTERN.test(p) : JS_TS_PATTERN.test(p)) &&
          fs.existsSync(path.join(rootDir, p)),
      )
    : null;

  const useDiffScopedScan =
    mode === "auto" && maxFindings === undefined && changedMatching !== null;

  if (useDiffScopedScan && changedMatching.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool,
      findings: [],
      baseFindings: [],
      changedFiles: [],
      mode,
    });
  }

  let headTargets = useDiffScopedScan ? changedMatching : matchingFiles;
  if (tool === "biome" && !useDiffScopedScan) {
    headTargets = includePlugins
      ? ["."]
      : matchingFiles.filter((p) => !p.startsWith("plugins/"));
  }

  const biomeInv =
    tool === "biome"
      ? resolveBiomeInvocation(rootDir, standardsDir, env)
      : null;
  const ruffInv =
    tool === "ruff" ? resolveRuffInvocation(rootDir, standardsDir, env) : null;

  const runForDir = (cwd, targets) => {
    if (tool === "biome" && biomeInv)
      return runBiome(cwd, targets, biomeInv, env);
    if (tool === "ruff" && ruffInv) return runRuff(cwd, targets, ruffInv, env);
    return runVulture(cwd, targets, env);
  };

  const headFindings = runForDir(rootDir, headTargets);
  let baseFindings;
  if (changedMatching && resolvedBaseRef) {
    const { tmpDir, staged } = stageBaseSnapshots(
      rootDir,
      resolvedBaseRef,
      changedMatching,
    );
    try {
      baseFindings = staged.length > 0 ? runForDir(tmpDir, staged) : [];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return evaluateStaticAnalysisRatchet({
    tool,
    findings: headFindings,
    ...(baseFindings !== undefined ? { baseFindings } : {}),
    ...(changedMatching ? { changedFiles: changedMatching } : {}),
    ...(maxFindings !== undefined ? { maxFindings } : {}),
    mode,
  });
}

function main() {
  const rawTool = (process.env.STATIC_ANALYSIS_TOOL || "").trim();
  if (!STATIC_ANALYSIS_TOOLS.includes(/** @type {any} */ (rawTool))) {
    process.stderr.write(
      `check-static-analysis: unsupported tool "${rawTool}"\n`,
    );
    process.exit(2);
  }
  const rawMode = (process.env.STATIC_ANALYSIS_MODE || "").trim();
  const mode =
    rawMode === "enforcing" || rawMode === "advisory" ? rawMode : undefined;
  const result = runStaticAnalysisCheck({
    tool: /** @type {any} */ (rawTool),
    rootDir: process.env.ROOT_DIR || process.cwd(),
    ...(mode ? { mode } : {}),
    baseRef: process.env.BASE_REF || "",
    standardsDir: process.env.STANDARDS_DIR || "",
    includePlugins: process.env.INCLUDE_PLUGINS !== "false",
    ratchetConfig:
      process.env.RATCHET_CONFIG || ".github/static-analysis-ratchets.json",
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${result.summaryMarkdown}\n`,
      "utf8",
    );
  }

  for (const item of result.blockingFindings) {
    process.stderr.write(
      `[error] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.code}] ${item.message}\n`,
    );
  }
  for (const item of result.advisoryFindings.slice(0, 25)) {
    process.stdout.write(
      `[advisory] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.code}] ${item.message}\n`,
    );
  }
  process.stdout.write(
    `${rawTool} (${result.mode}): ${result.report.summary}.\n`,
  );
  if (!result.ok) {
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
