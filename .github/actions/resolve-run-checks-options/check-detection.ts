import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  REPO_CODE_STATIC_ANALYSIS_TOOLS,
  STATIC_ANALYSIS_TOOL_REGISTRY,
  STATIC_ANALYSIS_TOOLS,
} from "#automation-core/types";

import { listRepoFiles } from "../check-static-analysis/tools/git-snapshots.mjs";
import { readBaseText } from "./base-document.ts";
import type { Settings } from "./strictest-settings.ts";
import { findTscInput } from "./tsconfig-scope.ts";

export interface RemovedConfig {
  readonly check: string;
  readonly setting: string;
  readonly file: string;
  readonly input: string | undefined;
}

export const OPTIONAL_REPO_CODE_CHECKS = [
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet-format",
] as const;

export const REPO_CODE_CHECKS: readonly string[] = [
  "markdown",
  "lychee-offline",
  ...REPO_CODE_STATIC_ANALYSIS_TOOLS,
  ...OPTIONAL_REPO_CODE_CHECKS,
];

export const STANDARDS_READING_CHECKS = [
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "lychee-offline",
  "max-file-lines",
  "policy-ratchets",
  "managed-files-guard",
  "zizmor",
  ...STATIC_ANALYSIS_TOOLS,
  "psscriptanalyzer",
] as const;

const SHELL_SCRIPT = /\.(?:sh|bash)$/u;
const SHELL_FILE_FINDER = path.join(import.meta.dirname, "../_shared/shell-files.sh");
const SHELL_FILE_RULE = "components/lefthook/lib/shell-files.sh";
const KEEP_SHELL_FILES =
  'source "$1" && source "$2" && mapfile -d "" -t files && keep_shell_files files && printf "%s" "$files"';
const POWERSHELL_FILE = /\.ps[dm]?1$/iu;
const POWERSHELL_SETTINGS = "PSScriptAnalyzerSettings.psd1";
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".work", "dist", "bin", "obj"]);

function findMatchingFile(
  dir: string,
  predicate: (fileName: string) => boolean,
  maxDepth: number,
): string | undefined {
  if (maxDepth < 0 || !fs.existsSync(dir)) return undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const match = entries.find((entry) => entry.isFile() && predicate(entry.name));
  if (match) return match.name;
  if (maxDepth === 0) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_SCAN_DIRS.has(entry.name)) continue;
    const nested = findMatchingFile(path.join(dir, entry.name), predicate, maxDepth - 1);
    if (nested !== undefined) return `${entry.name}/${nested}`;
  }
  return undefined;
}

const findDotnetProject = (rootDir: string): string | undefined =>
  findMatchingFile(
    rootDir,
    (name) => name.endsWith(".sln") || name.endsWith(".slnx") || name.endsWith(".csproj"),
    2,
  );

interface ConfigFoundCheck {
  readonly setting: string;
  readonly file: string;
  readonly findInput: (rootDir: string, config: string) => string | undefined;
}

const CONFIG_FOUND_CHECKS: Readonly<Record<string, ConfigFoundCheck>> = {
  tsc: { setting: "tsc", file: "tsconfig.json", findInput: findTscInput },
  pyright: {
    setting: "pyright",
    file: "pyrightconfig.json",
    findInput: (rootDir) =>
      listRepoFiles(rootDir).find((file) => STATIC_ANALYSIS_TOOL_REGISTRY.ty.files.test(file)),
  },
  "dotnet-format": { setting: "dotnetFormat", file: "global.json", findInput: findDotnetProject },
};

export function findRemovedConfigs(
  rootDir: string,
  baseRef: string,
  settings: Settings,
  setByName: Readonly<Record<string, unknown>>,
): RemovedConfig[] {
  if (baseRef === "") return [];
  return Object.entries(CONFIG_FOUND_CHECKS).flatMap(([check, { setting, file, findInput }]) => {
    const isLeftOff = settings[check] === "false" && Object.hasOwn(setByName, check);
    if (isLeftOff || fs.existsSync(path.join(rootDir, file))) return [];
    const config = readBaseText(rootDir, baseRef, file);
    if (config === undefined) return [];
    return [{ check, setting, file, input: findInput(rootDir, config) }];
  });
}

function hasShellFile(rootDir: string): boolean {
  const files = listRepoFiles(rootDir);
  if (files.some((file) => SHELL_SCRIPT.test(file))) return true;
  const extensionless = files.filter((file) => !path.basename(file).includes("."));
  if (extensionless.length === 0) return false;
  const standards = process.env.STANDARDS_DIR ?? "";
  const rule = path.join(standards, SHELL_FILE_RULE);
  if (!path.isAbsolute(standards) || !fs.existsSync(rule)) {
    throw new Error(
      `STANDARDS_DIR ("${standards}") holds no ${SHELL_FILE_RULE}, which says which files are shell files. Fix: set it to the absolute path of a checkout of melodic-software/standards, or restore the file there. Not a fix: turning shfmt off.`,
    );
  }
  const shellFiles = execFileSync(
    "bash",
    ["-c", KEEP_SHELL_FILES, "bash", rule, SHELL_FILE_FINDER],
    { cwd: rootDir, input: extensionless.join("\0") },
  );
  return shellFiles.length > 0;
}

function detectOptionalRepoCodeCheck(rootDir: string, key: string): boolean {
  const configFile = CONFIG_FOUND_CHECKS[key]?.file;
  if (configFile && !fs.existsSync(path.join(rootDir, configFile))) {
    return false;
  }
  switch (key) {
    case "shfmt":
      return hasShellFile(rootDir);
    case "psscriptanalyzer":
      return listRepoFiles(rootDir).some(
        (file) => POWERSHELL_FILE.test(file) && file !== POWERSHELL_SETTINGS,
      );
    case "dotnet-format":
      return findDotnetProject(rootDir) !== undefined;
    default:
      return configFile !== undefined;
  }
}

export function createCheckDetector(rootDir: string): (check: string) => boolean {
  const known = new Map<string, boolean>();
  return (check) => {
    const isDetected = known.get(check) ?? detectOptionalRepoCodeCheck(rootDir, check);
    known.set(check, isDetected);
    return isDetected;
  };
}
