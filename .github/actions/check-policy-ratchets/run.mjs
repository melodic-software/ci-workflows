import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  decodeBidiCandidateBytes,
  evaluatePolicyRatchets,
  isBinaryPath,
  isKnownTextPath,
  summarizePolicyRatchets,
} from "#automation-core/checks";

import { resolveDiffBaseRef } from "../check-static-analysis/tools/git-snapshots.mjs";
import {
  loadRatchetConfig,
  loadWorkingTreeConfig,
  mergeEvaluations,
  qualifyBaseRef,
  ratchetsWithMode,
  SHIPPED_DEFAULTS,
} from "./ratchet-config.mjs";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_PATH_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;

/**
 * List tracked git files in `rootDir` (null-delimited).
 * @param {string} rootDir
 * @returns {string[]}
 */
function listTrackedFiles(rootDir) {
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replaceAll("\\", "/"));
}

/**
 * Identify tracked paths explicitly marked `-text` / `binary` by `.gitattributes`.
 * @param {string} rootDir
 * @param {readonly string[]} candidates
 * @returns {Set<string>}
 */
function collectGitBinaryPaths(rootDir, candidates) {
  const unknownPaths = candidates.filter((p) => !isKnownTextPath(p));
  const binarySet = new Set();
  if (unknownPaths.length === 0) return binarySet;
  const res = spawnSync(
    "git",
    ["check-attr", "--stdin", "-z", "binary", "text"],
    {
      cwd: rootDir,
      input: `${unknownPaths.join("\0")}\0`,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (res.status !== 0 || !res.stdout) return binarySet;
  const tokens = res.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const file = tokens[i]?.replaceAll("\\", "/") ?? "";
    const attr = tokens[i + 1] ?? "";
    const val = tokens[i + 2] ?? "";
    if (
      file &&
      ((attr === "binary" && val === "set") ||
        (attr === "text" && val === "unset"))
    ) {
      binarySet.add(file);
    }
  }
  return binarySet;
}

/**
 * Collect tracked repository files with decoded text and raw bytes for D5 parity.
 * @param {string} rootDir
 * @param {readonly string[]} trackedFiles
 */
function collectPolicyScanFiles(rootDir, trackedFiles) {
  const files = [];
  for (const normalized of trackedFiles) {
    if (SKIP_PATH_PATTERN.test(normalized) || isBinaryPath(normalized)) {
      continue;
    }
    const full = path.join(rootDir, normalized);
    if (!existsSync(full)) continue;
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
      continue;
    }
    const raw = readFileSync(full);
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    files.push({
      path: normalized,
      content: decodeBidiCandidateBytes(bytes),
      bytes,
    });
  }
  return files;
}

/**
 * Read file text at `baseRef` from git, or return `null` when absent at base.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} filePath
 * @returns {string | null}
 */
function readBaseFile(rootDir, baseRef, filePath) {
  try {
    return execFileSync("git", ["show", `${baseRef}:${filePath}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Collect base-ref snapshots for changed tracked files.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {readonly { readonly path: string; readonly content: string }[]} headFiles
 */
function collectBaseSnapshot(rootDir, baseRef, headFiles) {
  const diffOut = execFileSync("git", ["diff", "--name-only", "-z", baseRef], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  const changedFiles = diffOut
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replaceAll("\\", "/"));
  const changedSet = new Set(changedFiles);
  const baseFiles = [];
  for (const file of headFiles) {
    const isContextBudgetPath =
      file.path === "AGENTS.md" ||
      file.path === "CLAUDE.md" ||
      file.path.endsWith("/AGENTS.md") ||
      /^\.github\/prompts\/[^/]+\.md$/u.test(file.path) ||
      /^packages\/automation-core\/src\/capabilities\/[^/]+\/[^/]+\.md$/u.test(
        file.path,
      );
    if (
      !isContextBudgetPath &&
      !/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file.path) &&
      !/^\.github\/actions\/.+\/action\.ya?ml$/u.test(file.path) &&
      !/\.(?:[cm]?[jt]s|[jt]sx|py|go|cs|sh|bash|bats|ps1|ya?ml|json|toml|ini|cfg)$/iu.test(
        file.path,
      )
    ) {
      continue;
    }
    if (!changedSet.has(file.path)) {
      baseFiles.push({ path: file.path, content: file.content });
      continue;
    }
    const content = readBaseFile(rootDir, baseRef, file.path);
    if (content !== null) {
      baseFiles.push({ path: file.path, content });
    }
  }
  return { baseFiles, changedFiles };
}

/**
 * Load optional diff-scoped mutation report JSON.
 * @param {string} rootDir
 * @param {string | undefined} reportPath
 */
function loadMutationReport(rootDir, reportPath) {
  if (!reportPath) return undefined;
  const full = path.isAbsolute(reportPath)
    ? reportPath
    : path.join(rootDir, reportPath);
  if (!existsSync(full)) return undefined;
  return JSON.parse(readFileSync(full, "utf8"));
}

const MODE_STRICTNESS = Object.freeze(["advisory", "auto", "enforcing"]);

/**
 * The strictest of the evaluations' modes.
 * @param {readonly ("auto" | "enforcing" | "advisory")[]} modes
 */
function strictestMode(modes) {
  return MODE_STRICTNESS[
    Math.max(...modes.map((m) => MODE_STRICTNESS.indexOf(m)))
  ];
}

/**
 * Resolve explicit file filter paths relative to `rootDir` (null when unset).
 * @param {string} rootDir
 * @param {readonly string[] | undefined} explicitFiles
 * @returns {string[] | null}
 */
function resolveExplicitFiles(rootDir, explicitFiles) {
  if (!explicitFiles || explicitFiles.length === 0) return null;
  const resolved = [];
  for (const raw of explicitFiles) {
    const abs = path.resolve(rootDir, raw);
    const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`--files path escapes rootDir: ${raw}`);
    }
    resolved.push(rel);
  }
  return [...new Set(resolved)];
}

/**
 * List changed tracked files against `HEAD` for fast local iteration.
 * @param {string} rootDir
 * @returns {string[]}
 */
function listChangedTrackedFiles(rootDir) {
  const out = execFileSync("git", ["diff", "--name-only", "-z", "HEAD"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  return out
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replaceAll("\\", "/"));
}

/**
 * Parse optional CLI flags (`--files <p...>`, `--changed`) when invoked directly.
 * @param {readonly string[]} argv
 * @returns {{ readonly files: string[]; readonly changed: boolean }}
 */
function parseCliArgs(argv) {
  const files = [];
  let changed = false;
  let collectingFiles = false;
  for (const arg of argv) {
    if (arg === "--changed") {
      changed = true;
      collectingFiles = false;
    } else if (arg === "--files") {
      collectingFiles = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown check-policy-ratchets flag: ${arg}`);
    } else if (collectingFiles) {
      files.push(arg);
    }
  }
  return { files, changed };
}

/**
 * Run policy ratchets against `rootDir`.
 * @param {{
 *   readonly rootDir?: string;
 *   readonly configPath?: string;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly baseRef?: string;
 *   readonly mutationReportPath?: string;
 *   readonly files?: readonly string[];
 *   readonly changedOnly?: boolean;
 * }} [options]
 */
export function runPolicyRatchets(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const resolvedBaseRef = qualifyBaseRef(options.baseRef);
  const settings = loadRatchetConfig({
    rootDir,
    explicitPath: options.configPath,
    baseRef: resolvedBaseRef,
  });
  const headSettings = resolvedBaseRef
    ? loadWorkingTreeConfig(rootDir, options.configPath)
    : null;

  const explicitFiles = resolveExplicitFiles(rootDir, options.files);
  const trackedFiles =
    explicitFiles ??
    (options.changedOnly
      ? listChangedTrackedFiles(rootDir)
      : listTrackedFiles(rootDir));
  const gitBinaryPaths = collectGitBinaryPaths(rootDir, trackedFiles);
  const files = collectPolicyScanFiles(rootDir, trackedFiles);
  const diffBaseRef = resolvedBaseRef
    ? resolveDiffBaseRef(rootDir, resolvedBaseRef)
    : "";
  const baseSnapshot = diffBaseRef
    ? collectBaseSnapshot(rootDir, diffBaseRef, files)
    : undefined;
  const mutationReport = loadMutationReport(
    rootDir,
    options.mutationReportPath,
  );
  const mode =
    options.mode === "enforcing" || options.mode === "advisory"
      ? options.mode
      : "auto";

  const evaluate = ({ config, source, mode: configMode }) =>
    evaluatePolicyRatchets({
      files,
      gitBinaryPaths,
      ...(baseSnapshot === undefined
        ? {}
        : {
            baseFiles: baseSnapshot.baseFiles,
            changedFiles: baseSnapshot.changedFiles,
          }),
      ...(mutationReport === undefined ? {} : { mutationReport }),
      ratchets:
        configMode === undefined
          ? ratchetsWithMode(config)
          : { ...ratchetsWithMode(config), mode: configMode },
      mode,
      configPath: source,
    });
  const baseResult = evaluate(settings);
  const configFields = {
    configSource: settings.source,
    configWarning: settings.warning,
  };
  const extraSettings = [
    ...(headSettings ? [headSettings] : []),
    ...(settings.substituted || headSettings?.substituted
      ? [{ ...SHIPPED_DEFAULTS, mode: ratchetsWithMode(settings.config).mode }]
      : []),
  ];
  if (extraSettings.length === 0) {
    return Object.freeze({ ...baseResult, ...configFields });
  }
  const extraResults = extraSettings.map(evaluate);
  const merged = {
    ...extraResults.reduce(mergeEvaluations, baseResult),
    mode: strictestMode([baseResult, ...extraResults].map((r) => r.mode)),
  };
  const summary = summarizePolicyRatchets({
    configPath: settings.source,
    filesCount: files.length,
    mode: merged.mode,
    buckets: merged,
    mutationReport: merged.mutationReport,
  });
  return Object.freeze({
    ...merged,
    report: summary.report,
    summaryMarkdown: summary.summaryMarkdown,
    ...configFields,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const rawMode = process.env.POLICY_RATCHETS_MODE || "auto";
  const mode =
    rawMode === "enforcing" || rawMode === "advisory" ? rawMode : "auto";
  const cli = parseCliArgs(process.argv.slice(2));
  let result;
  try {
    result = runPolicyRatchets({
      rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
      configPath: process.env.AUTOMATION_CONFIG_PATH || "",
      mode,
      baseRef: process.env.BASE_REF || "",
      mutationReportPath: process.env.MUTATION_REPORT_PATH || "",
      ...(cli.files.length > 0 ? { files: cli.files } : {}),
      ...(cli.changed ? { changedOnly: true } : {}),
    });
  } catch (error) {
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "outcome=failure\n", "utf8");
    }
    throw error;
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `outcome=${result.ok ? "success" : "failure"}\nconfig-source=${result.configSource.replaceAll(/[\r\n]/gu, " ")}\n`,
      "utf8",
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY && result.summaryMarkdown) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${result.summaryMarkdown}\n`,
      "utf8",
    );
  }

  for (const item of result.blockingFindings) {
    process.stderr.write(
      `[error] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.rule}] ${item.message}\n`,
    );
  }
  for (const item of result.advisoryFindings) {
    process.stdout.write(
      `[advisory] ${item.file}${item.line ? `:${String(item.line)}` : ""}: [${item.rule}] ${item.message}\n`,
    );
  }
  if (result.configWarning) {
    process.stdout.write(
      `::warning::${result.configWarning.replaceAll(/[\r\n]/gu, " ")}\n`,
    );
  }
  process.stdout.write(
    process.env.BASE_REF
      ? `policy-ratchets: ratchet settings from ${result.configSource}, blocking on findings under these or the head settings\n`
      : `policy-ratchets: ratchet settings from ${result.configSource}\n`,
  );
  process.stdout.write(
    `policy-ratchets (${result.mode}): ${String(result.blockingFindings.length)} blocking, ${String(result.advisoryFindings.length)} advisory.\n`,
  );
  if (!result.ok) {
    process.exitCode = 1;
  }
}
