import fs from "node:fs";
import path from "node:path";

import {
  REPO_CODE_STATIC_ANALYSIS_TOOLS,
  STANDARDS_READING_STATIC_ANALYSIS_TOOLS,
  STATIC_ANALYSIS_TOOL_REGISTRY,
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
  ...STANDARDS_READING_STATIC_ANALYSIS_TOOLS,
  "psscriptanalyzer",
] as const;

const POWERSHELL_SCRIPT = /\.psm?1$/iu;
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

export function detectOptionalRepoCodeCheck(rootDir: string, key: string): boolean {
  const configFile = CONFIG_FOUND_CHECKS[key]?.file;
  if (configFile && !fs.existsSync(path.join(rootDir, configFile))) {
    return false;
  }
  switch (key) {
    case "shfmt":
      return (
        findMatchingFile(rootDir, (name) => name.endsWith(".sh") || name.endsWith(".bash"), 3) !==
        undefined
      );
    case "psscriptanalyzer":
      return listRepoFiles(rootDir).some((file) => POWERSHELL_SCRIPT.test(file));
    case "dotnet-format":
      return findDotnetProject(rootDir) !== undefined;
    default:
      return configFile !== undefined;
  }
}
