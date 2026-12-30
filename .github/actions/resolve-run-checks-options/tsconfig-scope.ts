import path from "node:path";

import { JS_TS_PATTERN } from "#automation-core/types";

import { listRepoFiles } from "../check-static-analysis/tools/git-snapshots.mjs";
import { parseJsonConfig } from "../check-static-analysis/tools/json-config.mjs";

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/u;
const TSCONFIG_READS_JAVASCRIPT = /"(?:allowJs|checkJs)"\s*:\s*true/u;
const DEFAULT_TSCONFIG_EXCLUDES = ["node_modules", "bower_components", "jspm_packages"];
const GLOB_TOKEN = /\*\*\/|\/\*\*$|\*\*|\*|\?|./gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTsPath(rawPath: string): string {
  const withoutConfigDir = rawPath.replaceAll("\\", "/").replace(/^\$\{configDir\}(?:\/|$)/u, "");
  return path.posix.normalize(withoutConfigDir).replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function globTokenToRegex(token: string): string {
  if (token === "**/") return "(?:.*/)?";
  if (token === "/**") return "(?:/.*)?";
  if (token === "**") return ".*";
  if (token === "*") return "[^/]*";
  if (token === "?") return "[^/]";
  return escapeRegexLiteral(token);
}

function compileTsGlob(rawPattern: string): RegExp | undefined {
  const trimmed = rawPattern.trim();
  if (trimmed === "") return undefined;
  const norm = normalizeTsPath(trimmed);
  if (norm === "" || norm === ".") return /^/u;
  const lastSegment = norm.slice(norm.lastIndexOf("/") + 1);
  const hasWildcardOrCodeExt = /[*?]/u.test(lastSegment) || JS_TS_PATTERN.test(lastSegment);
  const glob = hasWildcardOrCodeExt ? norm : `${norm}/**/*`;
  return new RegExp(`^${glob.replace(GLOB_TOKEN, globTokenToRegex)}$`, "u");
}

function compilePatterns(patterns: readonly string[]): RegExp[] {
  return patterns.flatMap((pattern) => {
    const compiled = compileTsGlob(pattern);
    return compiled ? [compiled] : [];
  });
}

function isRepoSubdirectory(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === "") return false;
  const norm = normalizeTsPath(trimmed);
  return norm !== "" && norm !== "." && norm !== ".." && !norm.startsWith("../");
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parseTsconfigMatcher(tsconfig: string): ((file: string) => boolean) | undefined {
  let parsed: unknown;
  try {
    parsed = parseJsonConfig(tsconfig);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.extends !== undefined) return undefined;

  const compilerOptions = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : {};
  const isTrue = (value: unknown): boolean => typeof value === "boolean" && value;
  const readsJs = isTrue(compilerOptions.allowJs) || isTrue(compilerOptions.checkJs);
  const pattern = readsJs ? JS_TS_PATTERN : TYPESCRIPT_FILE;
  const hasFiles = Array.isArray(parsed.files);
  const explicitFiles = new Set(toStringArray(parsed.files).map(normalizeTsPath));
  const includeList = Array.isArray(parsed.include)
    ? toStringArray(parsed.include)
    : hasFiles
      ? []
      : ["**/*"];
  const defaultExcludes = [...DEFAULT_TSCONFIG_EXCLUDES];
  if (typeof compilerOptions.outDir === "string" && isRepoSubdirectory(compilerOptions.outDir)) {
    defaultExcludes.push(compilerOptions.outDir);
  }
  const excludeList = Array.isArray(parsed.exclude)
    ? toStringArray(parsed.exclude)
    : defaultExcludes;

  const includeMatchers = compilePatterns(includeList);
  const excludeMatchers = compilePatterns(excludeList);

  return (file: string) => {
    const norm = normalizeTsPath(file);
    if (explicitFiles.has(norm)) return true;
    if (!pattern.test(norm)) return false;
    if (!includeMatchers.some((re) => re.test(norm))) return false;
    return !excludeMatchers.some((re) => re.test(norm));
  };
}

export function findTscInput(rootDir: string, tsconfig: string): string | undefined {
  const matches = parseTsconfigMatcher(tsconfig);
  if (matches) return listRepoFiles(rootDir).find(matches);
  const pattern = TSCONFIG_READS_JAVASCRIPT.test(tsconfig) ? JS_TS_PATTERN : TYPESCRIPT_FILE;
  return listRepoFiles(rootDir).find((file) => pattern.test(file));
}
