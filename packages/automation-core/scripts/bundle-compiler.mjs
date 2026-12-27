import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import { assertPureVendorModule } from "./vendor-module-purity.mjs";

export const SOURCE_REPO = "melodic-software/ci-workflows";
export const SOURCE_PACKAGE = "@melodic-software/automation-core";
export const SOURCE_EXPORTS = Object.freeze(["./config", "./types"]);
export const COMPILER_PACKAGE = "typescript";
export const SOURCE_CONFIG_PATH = "packages/automation-core/src/shared/configuration";
export const SOURCE_KERNEL_PATH = "packages/automation-core/src/shared/kernel";
export const SOURCE_RETRY_PATH = "packages/automation-core/src/shared/runtime/retry.ts";
export const SOURCE_SCHEMAS_PATH = "schemas/v1";

const SUBPATH_IMPORT_PATTERN = /(\bfrom\s+["']|\bimport\s+["'])#shared\/([^"']+)(["'])/g;
const DECLARATION_FILE = /\.d\.ts$/;
const TYPE_IMPORT_PATTERN = /\bimport\((["']\.[^"']+["'])\)/g;
const PRIVATE_TYPE_PATTERN = /^(?=(?:interface|type) \w)/gm;
const TSC_VERSION_PATTERN = /^Version\s+(\S+)$/;

const BASE_TSC_OPTIONS = Object.freeze({
  target: "ES2024",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  allowImportingTsExtensions: true,
  rewriteRelativeImportExtensions: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  declaration: false,
  sourceMap: false,
  newLine: "lf",
  skipLibCheck: true,
  types: [],
});

export const compareCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toLf = (text) => text.replace(/\r\n/g, "\n");
const childOutput = (error) => `${error?.stdout ?? ""}${error?.stderr ?? ""}`.trim();

export function writeTextFile(rootDir, relPath, text) {
  const dest = join(rootDir, relPath);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text, "utf8");
}

export function walkFiles(rootDir, prefix = "") {
  if (!existsSync(rootDir)) return [];
  const out = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(join(rootDir, entry.name), rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function assertPureVendorFile(relPath, text) {
  if (DECLARATION_FILE.test(relPath)) {
    assertPureVendorModule(relPath, text.replace(TYPE_IMPORT_PATTERN, ";import $1;"));
  } else {
    assertPureVendorModule(relPath, text);
  }
}

function relativeSpecifier(fromDir, target) {
  const relativeTarget = posix.relative(fromDir, target);
  return relativeTarget.startsWith(".") ? relativeTarget : `./${relativeTarget}`;
}

export function transformSourceModule(relPath, sourceText, { checkPurity = true } = {}) {
  const relDir = posix.dirname(relPath);
  const transformed = sourceText.replace(
    SUBPATH_IMPORT_PATTERN,
    (_, prefix, target, quote) => `${prefix}${relativeSpecifier(relDir, target)}${quote}`,
  );
  if (checkPurity) {
    assertPureVendorModule(relPath, transformed);
  }
  return transformed;
}

export function resolveTscPath(sourceRoot, explicitPath = "") {
  if (explicitPath) return explicitPath;
  const candidates = [
    join(sourceRoot, "node_modules", ".bin", "tsc"),
    join(sourceRoot, "node_modules", "typescript", "bin", "tsc"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `TypeScript compiler not found under ${sourceRoot}/node_modules. Run \`npm --prefix ${sourceRoot} ci --ignore-scripts\` or pass --tsc <path>.`,
  );
}

export function readInstalledTscVersion(tscPath) {
  const stdout = execFileSync(tscPath, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const match = TSC_VERSION_PATTERN.exec(stdout.trim());
  if (!match) {
    throw new Error(`Unexpected ${tscPath} --version output: ${JSON.stringify(stdout.trim())}`);
  }
  return match[1];
}

export function collectResolverSources(
  sourceRoot,
  { includeRetry = false, checkPurity = true } = {},
) {
  const areas = [
    { area: "configuration", repoPath: SOURCE_CONFIG_PATH },
    { area: "kernel", repoPath: SOURCE_KERNEL_PATH },
  ];
  const tsModules = new Map();
  const sourcePaths = areas.map(({ repoPath }) => repoPath);
  for (const { area, repoPath } of areas) {
    const dir = join(sourceRoot, repoPath);
    if (!existsSync(dir)) {
      throw new Error(`Missing upstream source directory: ${dir}`);
    }
    const names = readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .sort(compareCodeUnits);
    if (names.length === 0) {
      throw new Error(`No .ts files found in ${dir}`);
    }
    for (const name of names) {
      const relPath = `${area}/${name}`;
      const raw = readFileSync(join(dir, name), "utf8");
      tsModules.set(relPath, transformSourceModule(relPath, raw, { checkPurity }));
    }
  }
  if (includeRetry) {
    const retryFile = join(sourceRoot, SOURCE_RETRY_PATH);
    if (!existsSync(retryFile)) {
      throw new Error(`Missing upstream retry module: ${retryFile}`);
    }
    const relPath = "runtime/retry.ts";
    tsModules.set(
      relPath,
      transformSourceModule(relPath, readFileSync(retryFile, "utf8"), {
        checkPurity,
      }),
    );
    sourcePaths.push(SOURCE_RETRY_PATH);
  }
  return { tsModules, sourcePaths };
}

export function compileResolverBundle(
  tsModules,
  { tscPath, layout = "flat", checkPurity = true, typeRoots = [], types = [] } = {},
) {
  if (layout !== "flat" && layout !== "shared") {
    throw new Error(`Unsupported bundle layout "${layout}" (expected "flat" or "shared")`);
  }
  const compilerVersion = readInstalledTscVersion(tscPath);
  const stageDir = mkdtempSync(join(tmpdir(), "automation-contract-bundle-"));
  const rootDir = layout === "shared" ? "./src" : "./src/shared";
  try {
    writeFileSync(join(stageDir, "package.json"), '{"type":"module"}\n', "utf8");
    const tsconfig = {
      compilerOptions: {
        ...BASE_TSC_OPTIONS,
        rootDir,
        outDir: "./out",
        ...(typeRoots.length > 0 ? { typeRoots } : {}),
        types,
      },
      include: ["src/shared/**/*.ts"],
    };
    writeFileSync(
      join(stageDir, "tsconfig.json"),
      `${JSON.stringify(tsconfig, null, 2)}\n`,
      "utf8",
    );
    for (const [relPath, text] of tsModules) {
      writeTextFile(join(stageDir, "src", "shared"), relPath, text);
    }
    const runTsc = (...args) =>
      execFileSync(tscPath, ["-p", join(stageDir, "tsconfig.json"), ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    runTsc();
    for (const [relPath, text] of tsModules) {
      writeTextFile(
        join(stageDir, "src", "shared"),
        relPath,
        text.replace(PRIVATE_TYPE_PATTERN, "export "),
      );
    }
    runTsc("--declaration", "--emitDeclarationOnly");
    const outDir = join(stageDir, "out");
    const outModules = new Map();
    for (const relOut of walkFiles(outDir)) {
      if (!/\.(?:js|d\.ts)$/.test(relOut)) {
        throw new Error(`Unexpected compiler artifact: ${relOut}`);
      }
      const text = toLf(readFileSync(join(outDir, relOut), "utf8"));
      if (checkPurity) {
        assertPureVendorFile(relOut, text);
      }
      outModules.set(relOut, text);
    }
    return { compilerVersion, modules: outModules };
  } catch (error) {
    const details = childOutput(error);
    throw details ? new Error(`tsc compilation failed:\n${details}`) : error;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
