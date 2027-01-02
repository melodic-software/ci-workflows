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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const STANDARDS_LOADER = ".github/scripts/load-standards-module.cjs";
const PURITY_MODULE = "components/vendor-module-purity/vendor-module-purity.mjs";

function findRepoFile(relPath) {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(current, relPath);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Unable to locate ${relPath} above ${import.meta.url}`);
}

const require = createRequire(import.meta.url);
const { loadStandardsModule } = require(findRepoFile(STANDARDS_LOADER));

export function assertPureVendorModule(fileName, sourceText) {
  const loaded = loadStandardsModule(process.env, PURITY_MODULE);
  if (loaded === null) {
    throw new Error(
      `STANDARDS_DIR names no checkout of melodic-software/standards that has ${PURITY_MODULE}, so the purity of ${fileName} was not checked. Fix: set STANDARDS_DIR to such a checkout, as .github/actions/download-standards/checkout.sh prints it. Not a fix: --no-purity.`,
    );
  }
  loaded.module.assertPureVendorModule(fileName, sourceText);
}

export const SOURCE_REPO = "melodic-software/ci-workflows";
export const SOURCE_PACKAGE = "@melodic-software/automation-core";
export const SOURCE_EXPORTS = Object.freeze(["./config", "./types"]);
export const COMPILER_PACKAGE = "typescript";
const SOURCE_CONFIG_PATH = "packages/automation-core/src/shared/configuration";
const SOURCE_KERNEL_PATH = "packages/automation-core/src/shared/kernel";
export const SOURCE_SCHEMAS_PATH = "schemas/v1";

const BASE_CAPABILITY_SLICES = new Set(["configuration", "kernel"]);

const OPTIONAL_CAPABILITY_SLICES = new Map([
  [
    "pr-snapshot",
    Object.freeze({
      exports: Object.freeze(["./code-hosting/pr-snapshot-parser"]),
      files: Object.freeze([
        Object.freeze({
          relPath: "code-hosting/pr-snapshot-parser.ts",
          repoPath: "packages/automation-core/src/shared/code-hosting/pr-snapshot-parser.ts",
        }),
      ]),
    }),
  ],
  [
    "retry-policy",
    Object.freeze({
      exports: Object.freeze(["./runtime/retry-policy"]),
      files: Object.freeze([
        Object.freeze({
          relPath: "runtime/retry-policy.ts",
          repoPath: "packages/automation-core/src/shared/runtime/retry-policy.ts",
        }),
      ]),
    }),
  ],
  [
    "telemetry-primitives",
    Object.freeze({
      exports: Object.freeze([
        "./telemetry/otlp-primitives",
        "./telemetry/sha256-pure",
        "./telemetry/trace-context",
      ]),
      files: Object.freeze([
        Object.freeze({
          relPath: "telemetry/sha256-pure.ts",
          repoPath: "packages/automation-core/src/shared/telemetry/sha256-pure.ts",
        }),
        Object.freeze({
          relPath: "telemetry/trace-context.ts",
          repoPath: "packages/automation-core/src/shared/telemetry/trace-context.ts",
        }),
        Object.freeze({
          relPath: "telemetry/otlp-primitives.ts",
          repoPath: "packages/automation-core/src/shared/telemetry/otlp-primitives.ts",
        }),
      ]),
    }),
  ],
]);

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

export function normalizeCapabilitySlices(rawSlices = []) {
  if (!Array.isArray(rawSlices)) {
    throw new Error("slices must be an array of capability slice names");
  }
  const optional = new Set();
  const validNames = [...BASE_CAPABILITY_SLICES, ...OPTIONAL_CAPABILITY_SLICES.keys()].sort(
    compareCodeUnits,
  );
  for (const entry of rawSlices) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error("slices entries must be non-empty strings");
    }
    const name = entry.trim();
    if (BASE_CAPABILITY_SLICES.has(name)) {
      continue;
    }
    if (!OPTIONAL_CAPABILITY_SLICES.has(name)) {
      throw new Error(
        `Unknown capability slice "${name}" (valid slices: ${validNames.join(", ")})`,
      );
    }
    optional.add(name);
  }
  return [...optional].sort(compareCodeUnits);
}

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

function transformSourceModule(relPath, sourceText, { checkPurity = true } = {}) {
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

function readInstalledTscVersion(tscPath) {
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

export function collectResolverSources(sourceRoot, { slices = [], checkPurity = true } = {}) {
  const normalizedSlices = normalizeCapabilitySlices(slices);
  const areas = [
    { area: "configuration", repoPath: SOURCE_CONFIG_PATH },
    { area: "kernel", repoPath: SOURCE_KERNEL_PATH },
  ];
  const tsModules = new Map();
  const sourcePaths = areas.map(({ repoPath }) => repoPath);
  const exportsList = [...SOURCE_EXPORTS];
  for (const { area, repoPath } of areas) {
    const dir = join(sourceRoot, repoPath);
    if (!existsSync(dir)) {
      throw new Error(`Missing upstream source directory: ${dir}`);
    }
    const names = readdirSync(dir)
      .filter((name) => /\.(?:ts|json)$/.test(name) && !name.endsWith(".test.ts"))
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
  for (const sliceName of normalizedSlices) {
    const spec = OPTIONAL_CAPABILITY_SLICES.get(sliceName);
    for (const file of spec.files) {
      const absFile = join(sourceRoot, file.repoPath);
      if (!existsSync(absFile)) {
        throw new Error(`Missing upstream slice module (${sliceName}): ${absFile}`);
      }
      tsModules.set(
        file.relPath,
        transformSourceModule(file.relPath, readFileSync(absFile, "utf8"), { checkPurity }),
      );
      sourcePaths.push(file.repoPath);
    }
    exportsList.push(...spec.exports);
  }
  return { tsModules, sourcePaths, exportsList };
}

export function compileResolverBundle(
  tsModules,
  { tscPath, layout = "flat", checkPurity = true } = {},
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
      compilerOptions: { ...BASE_TSC_OPTIONS, rootDir, outDir: "./out" },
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
      if (!/\.(?:js|json|d\.ts)$/.test(relOut)) {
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
