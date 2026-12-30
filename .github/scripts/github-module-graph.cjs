"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");
const SCRIPTS_DIR = path.join(REPO_ROOT, ".github", "scripts");
const MODULE_EXTENSIONS = [".mjs", ".cjs", ".js", ".ts", ".mts"];
const MODULE_EXT_SET = new Set(MODULE_EXTENSIONS);
const COMMENTS_OR_STRINGS_RE =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const MODULE_SPECIFIER_RE =
  /(?:(?:import|export)\s+(?:[^"'`;]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/gu;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:c|m)?[jt]s$/u;

function walkFiles(dir, { skipDirs = new Set(["node_modules", ".git"]) } = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...walkFiles(full, { skipDirs }));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function stripJsComments(source) {
  return source.replace(COMMENTS_OR_STRINGS_RE, (match) =>
    match.startsWith("//") || match.startsWith("/*") ? " " : match,
  );
}

function extractModuleSpecifiers(source) {
  const specifiers = [];
  for (const match of stripJsComments(source).matchAll(MODULE_SPECIFIER_RE)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function listGithubJsTsFiles() {
  const skipDirs = new Set(["node_modules", ".git", "fixtures"]);
  return [ACTIONS_DIR, SCRIPTS_DIR]
    .flatMap((dir) => walkFiles(dir, { skipDirs }))
    .filter((file) => MODULE_EXT_SET.has(path.extname(file)));
}

function resolveFileCandidate(candidate) {
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }
  for (const ext of MODULE_EXTENSIONS) {
    const withExt = `${candidate}${ext}`;
    if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) {
      return withExt;
    }
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    for (const ext of MODULE_EXTENSIONS) {
      const idx = path.join(candidate, `index${ext}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx;
      }
    }
  }
  return null;
}

const packageImportsCache = new Map();

function readPackageImports(pkgDir) {
  if (!packageImportsCache.has(pkgDir)) {
    const pkgPath = path.join(pkgDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const entries = Object.entries(pkg.imports ?? {}).sort(
      ([a], [b]) => Number(a.includes("*")) - Number(b.includes("*")) || b.length - a.length,
    );
    packageImportsCache.set(pkgDir, entries);
  }
  return packageImportsCache.get(pkgDir);
}

function findNearestPackageDir(fromFile) {
  let dir = path.dirname(fromFile);
  while (true) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    if (dir === REPO_ROOT) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function unwrapImportTarget(value) {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return null;
  for (const key of ["node", "import", "require", "default"]) {
    if (key in value) {
      const resolved = unwrapImportTarget(value[key]);
      if (resolved) return resolved;
    }
  }
  return null;
}

function matchImportPattern(specifier, pattern, rawTarget, pkgDir) {
  const target = unwrapImportTarget(rawTarget);
  if (!target) return null;
  if (!pattern.includes("*")) {
    return specifier === pattern ? path.resolve(pkgDir, target) : null;
  }
  const [prefix, suffix] = pattern.split("*");
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return null;
  const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
  return path.resolve(
    pkgDir,
    target.replaceAll("*", () => wildcard),
  );
}

function resolveImportMapTarget(fromFile, specifier) {
  const pkgDir = findNearestPackageDir(fromFile);
  if (!pkgDir) return null;
  for (const [pattern, rawTarget] of readPackageImports(pkgDir)) {
    const matched = matchImportPattern(specifier, pattern, rawTarget, pkgDir);
    if (matched) return matched;
  }
  return null;
}

function resolveLocalModuleTarget(fromFile, specifier) {
  if (specifier.startsWith(".")) {
    return resolveFileCandidate(path.resolve(path.dirname(fromFile), specifier));
  }
  if (specifier.startsWith("#")) {
    const mapped = resolveImportMapTarget(fromFile, specifier);
    return mapped ? resolveFileCandidate(mapped) : null;
  }
  return null;
}

function collectTransitiveLocalModules(entryFiles) {
  const visited = new Set(entryFiles);
  const queue = [...entryFiles];
  const unresolved = [];
  while (queue.length > 0) {
    const current = queue.shift();
    const relCurrent = path.relative(REPO_ROOT, current).replaceAll("\\", "/");
    for (const spec of extractModuleSpecifiers(fs.readFileSync(current, "utf8"))) {
      if (!spec.startsWith(".") && !spec.startsWith("#")) continue;
      const target = resolveLocalModuleTarget(current, spec);
      if (!target) {
        unresolved.push(`${relCurrent} -> ${spec}`);
        continue;
      }
      if (!visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }
  return {
    modules: [...visited]
      .map((file) => path.relative(REPO_ROOT, file).replaceAll("\\", "/"))
      .sort((a, b) => a.localeCompare(b)),
    unresolved: [...new Set(unresolved)].sort((a, b) => a.localeCompare(b)),
  };
}

module.exports = {
  ACTIONS_DIR,
  MODULE_EXT_SET,
  REPO_ROOT,
  SCRIPTS_DIR,
  TEST_FILE_RE,
  collectTransitiveLocalModules,
  extractModuleSpecifiers,
  listGithubJsTsFiles,
  resolveLocalModuleTarget,
  stripJsComments,
  walkFiles,
};
