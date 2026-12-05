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
 * Return changed file paths relative to `baseRef`, or `null` if `baseRef` cannot be resolved.
 * @param {string} rootDir
 * @param {string} baseRef
 * @returns {string[] | null}
 */
function listChangedFiles(rootDir, baseRef) {
  if (!baseRef) return null;
  const check = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", baseRef],
    {
      cwd: rootDir,
      stdio: "ignore",
    },
  );
  if (check.status !== 0) return null;
  const diff = spawnSync("git", ["diff", "--name-only", "-z", baseRef], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (diff.status !== 0 || !diff.stdout) return null;
  return diff.stdout
    .toString("utf8")
    .split("\0")
    .map((entry) => normalizeFindingPath(entry))
    .filter((entry) => entry.length > 0);
}

/**
 * Check whether an executable exists on `PATH`.
 * @param {string} name
 * @returns {boolean}
 */
function hasCommand(name) {
  const res = spawnSync(
    "bash",
    ["-c", 'command -v "$1" >/dev/null 2>&1', "_", name],
    {
      stdio: "ignore",
    },
  );
  return res.status === 0;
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
  try {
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
  } catch {
    return {};
  }
}

/**
 * Materialize `baseRef` snapshots of `files` into a temporary directory for fast base-vs-head scans.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {readonly string[]} files
 */
function stageBaseSnapshots(rootDir, baseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-sa-base-"));
  /** @type {string[]} */
  const staged = [];
  for (const rel of files) {
    const res = spawnSync("git", ["show", `${baseRef}:${rel}`], {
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
 * Resolve `biome` command and config path (repo config or `standards/components/biome/biome.json`).
 * @param {string} rootDir
 * @param {string} standardsDir
 */
function resolveBiomeInvocation(rootDir, standardsDir) {
  const localBin = path.join(rootDir, "node_modules", ".bin", "biome");
  const cmd = fs.existsSync(localBin)
    ? [localBin]
    : hasCommand("biome")
      ? ["biome"]
      : ["npx", "--yes", `@biomejs/biome@${PINNED_BIOME_VERSION}`];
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
 * Resolve `ruff` command and 22-family config path (repo config or `standards/ruff.toml`).
 * @param {string} rootDir
 * @param {string} standardsDir
 */
function resolveRuffInvocation(rootDir, standardsDir) {
  const cmd = hasCommand("ruff")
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
 * Execute `biome check --reporter=json` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 */
function runBiome(cwd, targets, inv) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--reporter=json"];
  if (inv.configPath) args.push(`--config-path=${inv.configPath}`);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseBiomeJsonFindings(res.stdout || "", cwd);
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 */
function runRuff(cwd, targets, inv) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--output-format=json"];
  if (inv.configPath) args.push("--config", inv.configPath);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseRuffJsonFindings(res.stdout || "", cwd);
}

/**
 * Execute `vulture --min-confidence 80` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 */
function runVulture(cwd, targets) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("vulture")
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
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseVultureTextFindings(res.stdout || "", cwd);
}

/**
 * Execute `knip --reporter json` in `rootDir`.
 * @param {string} rootDir
 */
function runKnip(rootDir) {
  const localBin = path.join(rootDir, "node_modules", ".bin", "knip");
  const cmd = fs.existsSync(localBin)
    ? [localBin]
    : hasCommand("knip")
      ? ["knip"]
      : ["npx", "--yes", `knip@${PINNED_KNIP_VERSION}`];
  const res = spawnSync(cmd[0], [...cmd.slice(1), "--reporter", "json"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseKnipJsonFindings(res.stdout || "", rootDir);
}

/**
 * Execute `osv-scanner scan source --format=json` using preinstalled or checksum+SLSA-verified binary.
 * @param {string} rootDir
 */
function runOsvScanner(rootDir) {
  const binary = execFileSync(
    "bash",
    [path.join(ACTION_DIR, "install-osv.sh")],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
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
      { cwd: rootDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    if (res.status !== 0 && res.status !== 1 && res.status !== 128) {
      throw new Error(
        `osv-scanner exited with status ${String(res.status)}: ${(res.stderr || "").trim()}`,
      );
    }
    const jsonText = fs.existsSync(outFile)
      ? fs.readFileSync(outFile, "utf8")
      : "";
    return parseOsvJsonFindings(jsonText, rootDir);
  } finally {
    fs.rmSync(outFile, { force: true });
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
 * }} opts
 */
export function runStaticAnalysisCheck(opts) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const tool = opts.tool;
  const ratchetCfg = loadRatchetConfig(
    rootDir,
    opts.ratchetConfig || ".github/static-analysis-ratchets.json",
    tool,
  );
  const mode = opts.mode || ratchetCfg.mode || "auto";
  const maxFindings = ratchetCfg.maxFindings;
  const baseRef = (opts.baseRef || "").trim();
  const standardsDir = (opts.standardsDir || "").trim();
  const includePlugins = opts.includePlugins !== false;

  const repoFiles = listRepoFiles(rootDir).filter(
    (p) => !SKIP_DIRS_PATTERN.test(p),
  );
  const changedAll = listChangedFiles(rootDir, baseRef);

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
    const findings = runOsvScanner(rootDir);
    return evaluateStaticAnalysisRatchet({
      tool,
      findings,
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
    const hasKnipConfigFile = [
      "knip.json",
      "knip.jsonc",
      "knip.config.js",
      "knip.config.mjs",
      "knip.config.cjs",
      "knip.config.ts",
    ].some((name) => fs.existsSync(path.join(rootDir, name)));
    let hasPkgKnip = false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      hasPkgKnip = Boolean(pkg && typeof pkg === "object" && "knip" in pkg);
    } catch {
      hasPkgKnip = false;
    }
    const configured = hasKnipConfigFile || hasPkgKnip;
    const findings = runKnip(rootDir);
    const changedJs =
      configured && changedAll
        ? changedAll.filter((p) => JS_TS_PATTERN.test(p))
        : undefined;
    const baseFindings =
      configured && changedAll && baseRef
        ? findings.filter(
            (f) =>
              spawnSync("git", ["cat-file", "-e", `${baseRef}:${f.file}`], {
                cwd: rootDir,
                stdio: "ignore",
              }).status === 0,
          )
        : undefined;
    return evaluateStaticAnalysisRatchet({
      tool,
      findings,
      ...(baseFindings ? { baseFindings } : {}),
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
    const pluginsDir = path.join(rootDir, "plugins");
    const hasPluginsJs =
      includePlugins &&
      fs.existsSync(pluginsDir) &&
      matchingFiles.some((p) => p.startsWith("plugins/"));
    headTargets = hasPluginsJs ? [".", "plugins"] : ["."];
  }

  const biomeInv =
    tool === "biome" ? resolveBiomeInvocation(rootDir, standardsDir) : null;
  const ruffInv =
    tool === "ruff" ? resolveRuffInvocation(rootDir, standardsDir) : null;

  const runForDir = (cwd, targets) => {
    if (tool === "biome" && biomeInv) return runBiome(cwd, targets, biomeInv);
    if (tool === "ruff" && ruffInv) return runRuff(cwd, targets, ruffInv);
    return runVulture(cwd, targets);
  };

  const headFindings = runForDir(rootDir, headTargets);
  let baseFindings;
  if (changedMatching && baseRef) {
    const { tmpDir, staged } = stageBaseSnapshots(
      rootDir,
      baseRef,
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
  const rawMode = (process.env.STATIC_ANALYSIS_MODE || "auto").trim();
  const mode =
    rawMode === "enforcing" || rawMode === "advisory" ? rawMode : "auto";
  const result = runStaticAnalysisCheck({
    tool: /** @type {any} */ (rawTool),
    rootDir: process.env.ROOT_DIR || process.cwd(),
    mode,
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
