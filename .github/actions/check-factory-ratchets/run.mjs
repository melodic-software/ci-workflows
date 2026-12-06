import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { evaluateFactoryRatchets } from "#factory-core/checks";
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  loadConfig,
} from "#factory-core/config";

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const SKIP_PATH_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;
const SKIP_EXT_PATTERN =
  /\.(?:png|jpe?g|gif|ico|webp|pdf|zip|gz|tar|wasm|hex|lock|svg)$/iu;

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
    .filter((entry) => entry.length > 0);
}

/**
 * Read tracked non-binary text files from `rootDir`.
 * @param {string} rootDir
 * @returns {{ readonly path: string; readonly content: string }[]}
 */
function collectTrackedTextFiles(rootDir) {
  /** @type {{ readonly path: string; readonly content: string }[]} */
  const files = [];
  for (const rel of listTrackedFiles(rootDir)) {
    const normalized = rel.replaceAll("\\", "/");
    if (
      SKIP_PATH_PATTERN.test(normalized) ||
      SKIP_EXT_PATTERN.test(normalized)
    ) {
      continue;
    }
    const full = path.join(rootDir, rel);
    if (!existsSync(full)) continue;
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TEXT_BYTES) {
      continue;
    }
    const buf = readFileSync(full);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) continue;
    files.push({ path: normalized, content: buf.toString("utf8") });
  }
  return files;
}

/**
 * Read a file at `baseRef` from git, returning `null` if it does not exist on the base ref.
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
 * Read base-ref contents for changed tracked files when `baseRef` resolves cleanly in git.
 * Unchanged files mirror head so ratchet comparison runs in O(changed files) instead of O(repo).
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {readonly { readonly path: string; readonly content: string }[]} headFiles
 * @returns {{ readonly baseFiles: { readonly path: string; readonly content: string }[]; readonly changedFiles: string[] } | undefined}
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
    .filter((entry) => entry.length > 0);
  const changedSet = new Set(changedFiles);
  /** @type {{ readonly path: string; readonly content: string }[]} */
  const baseFiles = [];
  for (const file of headFiles) {
    const isContextBudgetPath =
      file.path === "AGENTS.md" ||
      file.path === "CLAUDE.md" ||
      file.path.endsWith("/AGENTS.md") ||
      /^\.github\/prompts\/[^/]+\.md$/u.test(file.path) ||
      /^packages\/factory-core\/src\/slices\/[^/]+\/[^/]+\.md$/u.test(
        file.path,
      );
    if (
      !isContextBudgetPath &&
      !/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file.path) &&
      !/^\.github\/actions\/.+\/action\.ya?ml$/u.test(file.path) &&
      !/\.(?:[cm]?js|[cm]?ts|py|go|sh|bash|ps1|ya?ml|json)$/u.test(file.path)
    ) {
      continue;
    }
    if (!changedSet.has(file.path)) {
      baseFiles.push(file);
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
 * Load an optional diff-scoped mutation test report JSON file.
 * @param {string} rootDir
 * @param {string | undefined} reportPath
 * @returns {Record<string, unknown> | undefined}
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
 * Run `.factory.json` ratchets against `rootDir`.
 * @param {{
 *   readonly rootDir?: string;
 *   readonly configPath?: string;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly baseRef?: string;
 *   readonly mutationReportPath?: string;
 * }} [options]
 */
export function runFactoryRatchets(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const fullConfigPath = path.join(rootDir, configPath);
  const config = existsSync(fullConfigPath)
    ? loadConfig(
        { [configPath]: readFileSync(fullConfigPath, "utf8") },
        { configPath },
      )
    : DEFAULT_FACTORY_CONFIG;

  const files = collectTrackedTextFiles(rootDir);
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

  return evaluateFactoryRatchets({
    files,
    ...(baseSnapshot !== undefined
      ? {
          baseFiles: baseSnapshot.baseFiles,
          changedFiles: baseSnapshot.changedFiles,
        }
      : {}),
    ...(mutationReport !== undefined ? { mutationReport } : {}),
    ratchets: config.checks.ratchets,
    mode,
    configPath,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const rawMode = process.env.FACTORY_RATCHETS_MODE || "auto";
  const mode =
    rawMode === "enforcing" || rawMode === "advisory" ? rawMode : "auto";
  const result = runFactoryRatchets({
    rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.FACTORY_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    mode,
    baseRef: process.env.BASE_REF || "",
    mutationReportPath: process.env.FACTORY_MUTATION_REPORT_PATH || "",
  });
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
    `factory-ratchets (${result.mode}): ${String(result.blockingFindings.length)} blocking, ${String(result.advisoryFindings.length)} advisory.\n`,
  );
  if (!result.ok) {
    process.exitCode = 1;
  }
}
