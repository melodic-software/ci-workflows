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
} from "#automation-core/checks";
import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  loadConfig,
} from "#automation-core/config";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_PATH_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;
const CONFIG_PROBE_ORDER = Object.freeze([
  "automation.json",
  ".github/automation.json",
  ".factory.json",
]);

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
 * Resolve config path honoring explicit input else probing `automation.json`,
 * `.github/automation.json`, and legacy `.factory.json`.
 * @param {string} rootDir
 * @param {string | undefined} explicitPath
 * @returns {string}
 */
export function resolvePolicyConfigPath(rootDir, explicitPath) {
  const trimmed = String(explicitPath ?? "").trim();
  if (trimmed) return trimmed;
  for (const candidate of CONFIG_PROBE_ORDER) {
    if (existsSync(path.join(rootDir, candidate))) return candidate;
  }
  return DEFAULT_CONFIG_PATH;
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
 * Collect base-ref snapshots for changed tracked files when `baseRef` resolves in git.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {readonly { readonly path: string; readonly content: string }[]} headFiles
 */
function collectBaseSnapshot(rootDir, baseRef, headFiles) {
  if (!baseRef) return undefined;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", baseRef], {
      cwd: rootDir,
      stdio: "ignore",
    });
  } catch {
    return undefined;
  }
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

/**
 * Run policy ratchets against `rootDir`.
 * @param {{
 *   readonly rootDir?: string;
 *   readonly configPath?: string;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly baseRef?: string;
 *   readonly mutationReportPath?: string;
 * }} [options]
 */
export function runPolicyRatchets(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const configPath = resolvePolicyConfigPath(rootDir, options.configPath);
  const fullConfigPath = path.join(rootDir, configPath);
  const config = existsSync(fullConfigPath)
    ? loadConfig({
        jsonText: readFileSync(fullConfigPath, "utf8"),
        sourcePath: configPath,
      })
    : DEFAULT_AUTOMATION_CONFIG;

  const trackedFiles = listTrackedFiles(rootDir);
  const gitBinaryPaths = collectGitBinaryPaths(rootDir, trackedFiles);
  const files = collectPolicyScanFiles(rootDir, trackedFiles);
  const resolvedBaseRef = options.baseRef
    ? options.baseRef.startsWith("origin/") ||
      options.baseRef.startsWith("refs/")
      ? options.baseRef
      : `origin/${options.baseRef}`
    : "";
  const baseSnapshot = resolvedBaseRef
    ? collectBaseSnapshot(rootDir, resolvedBaseRef, files)
    : undefined;
  const mutationReport = loadMutationReport(
    rootDir,
    options.mutationReportPath,
  );
  const mode =
    options.mode === "enforcing" || options.mode === "advisory"
      ? options.mode
      : "auto";

  return evaluatePolicyRatchets({
    files,
    gitBinaryPaths,
    ...(baseSnapshot === undefined
      ? {}
      : {
          baseFiles: baseSnapshot.baseFiles,
          changedFiles: baseSnapshot.changedFiles,
        }),
    ...(mutationReport === undefined ? {} : { mutationReport }),
    ratchets: config.checks?.ratchets ?? {},
    mode,
    configPath,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const rawMode = process.env.POLICY_RATCHETS_MODE || "auto";
  const mode =
    rawMode === "enforcing" || rawMode === "advisory" ? rawMode : "auto";
  const result = runPolicyRatchets({
    rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.AUTOMATION_CONFIG_PATH || "",
    mode,
    baseRef: process.env.BASE_REF || "",
    mutationReportPath: process.env.MUTATION_REPORT_PATH || "",
  });

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `outcome=${result.ok ? "success" : "failure"}\n`,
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
  process.stdout.write(
    `policy-ratchets (${result.mode}): ${String(result.blockingFindings.length)} blocking, ${String(result.advisoryFindings.length)} advisory.\n`,
  );
  if (!result.ok) {
    process.exitCode = 1;
  }
}
